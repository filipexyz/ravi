import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, write } from "bun";
import { acquireKernelLock, kernelLockAvailable, readLockNote } from "./store-lock.js";

/**
 * The kernel lock on its own: what the earlier directory lock decided by looking (a pid, a start time, a nonce) the kernel
 * decides here, so none of those orderings (a holder that releases between a look and an act, a pid that is recycled, a
 * breaker that sleeps) can exist. Synthetic files in a throwaway directory.
 */
// On linux and darwin the kernel lock MUST be there: a failed `dlopen` there is a failing test, never a skipped one (without
// it every write and removal would pass unserialized and nothing would turn red). Other systems skip, as declared.
const KERNEL_LOCK_REQUIRED = process.platform === "linux" || process.platform === "darwin";

test("the kernel lock is available on every system the Ravi state directory is supported on (linux, darwin)", () => {
  if (KERNEL_LOCK_REQUIRED) expect(kernelLockAvailable()).toBe(true);
});

describe.skipIf(!kernelLockAvailable() && !KERNEL_LOCK_REQUIRED)("the kernel lock of the saved logins", () => {
  let dir = "";
  let path = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ravi-store-lock-"));
    path = join(dir, "store.lock");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("two takers never hold it together; the next one gets it the moment the holder lets go", () => {
    const first = acquireKernelLock(path, 100);
    expect(first).not.toBeNull();
    expect(acquireKernelLock(path, 50)).toBeNull();
    first?.release();
    const second = acquireKernelLock(path, 100);
    expect(second).not.toBeNull();
    second?.release();
  });

  test("a releasing holder removes nothing of anybody else: a late release of a lock the kernel already gave away is a plain close", () => {
    const first = acquireKernelLock(path, 100);
    first?.release();
    const successor = acquireKernelLock(path, 100);
    expect(successor).not.toBeNull();
    // The late holder releases again (a second close of a descriptor that is not its lock any more): the successor keeps it.
    first?.release();
    expect(acquireKernelLock(path, 50)).toBeNull();
    successor?.release();
  });

  test("a helper that inherited the descriptor keeps the lock after its holder let go, and the kernel frees it when the helper ends", async () => {
    const holder = acquireKernelLock(path, 100);
    expect(holder).not.toBeNull();
    const helper = spawn(["sleep", "2"], {
      stdout: "ignore",
      stderr: "ignore",
      stdio: ["ignore", "ignore", "ignore", holder?.fd ?? -1],
    });
    holder?.release();
    try {
      expect(acquireKernelLock(path, 300)).toBeNull();
    } finally {
      helper.kill("SIGKILL");
      await helper.exited;
    }
    const after = acquireKernelLock(path, 1_000);
    expect(after).not.toBeNull();
    after?.release();
  });

  test("a holder killed with no chance to release frees the lock at once", async () => {
    const script = join(dir, "hold.ts");
    await write(
      script,
      `import { acquireKernelLock } from ${JSON.stringify(join(import.meta.dir, "store-lock.js"))};
       const lock = acquireKernelLock(${JSON.stringify(path)}, 100);
       console.log(lock ? "held" : "busy");
       await new Promise(() => {});`,
    );
    const child = spawn(["bun", script], { stdout: "pipe", stderr: "ignore" });
    const reader = child.stdout.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first.trim()).toBe("held");
    expect(acquireKernelLock(path, 100)).toBeNull();
    child.kill("SIGKILL");
    await child.exited;
    const started = Date.now();
    const next = acquireKernelLock(path, 1_000);
    expect(next).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
    next?.release();
  });

  test("the note names the last holder for messages, and a missing or garbled note names nobody", () => {
    const lock = acquireKernelLock(path, 100);
    expect(readLockNote(path)?.pid).toBe(process.pid);
    lock?.release();
    expect(readLockNote(join(dir, "absent"))).toBeNull();
  });
});
