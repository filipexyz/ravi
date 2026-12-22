import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  breakStaleCloudRefreshLock,
  cloudRefreshLockPath,
  setCloudRefreshLockFallbackHookForTests,
  setCloudRefreshLockLinkForTests,
  setCloudRefreshLockPublishHookForTests,
  withCloudRefreshLock,
} from "./refresh-lock.js";

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "ravi-cloud-refresh-lock-"));
});

afterEach(() => {
  setCloudRefreshLockPublishHookForTests(null);
  setCloudRefreshLockLinkForTests(null);
  setCloudRefreshLockFallbackHookForTests(null);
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

  // CX-B24 of 7c2a532: a creator suspended between creating the lock file and writing its owner could be judged dead by a waiter
  // that took the file away, and then resumed and ran as a second holder. The lock is published with its owner already written, so
  // a creator that is suspended before the publication holds nothing and, once resumed, waits for whoever took the lock.
  test("CX-B24 (a creator suspended before it publishes its lock): nothing is visible at the lock path meanwhile, and when another holder took the lock the creator does not run until that holder is done", async () => {
    const env = { ...process.env, RAVI_STATE_DIR: stateDir };
    const path = cloudRefreshLockPath(env);
    const seenWhileSuspended: boolean[] = [];
    setCloudRefreshLockPublishHookForTests((lockPath) => {
      setCloudRefreshLockPublishHookForTests(null);
      // The creator is suspended here: its lock is not visible to a waiter, so there is nothing to judge dead and take away.
      seenWhileSuspended.push(existsSync(lockPath));
      // Another holder takes the lock meanwhile (a live process, a fresh lock).
      writeFileSync(lockPath, `${process.pid} another-holder`, { mode: 0o600 });
    });
    let runs = 0;
    const creator = withCloudRefreshLock(
      async () => {
        runs += 1;
      },
      { env, timeoutMs: 10_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(seenWhileSuspended).toEqual([false]);
    // The creator resumed: it is not a holder while another one holds the lock.
    expect(runs).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(`${process.pid} another-holder`);
    unlinkSync(path);
    await creator;
    expect(runs).toBe(1);
    expect(existsSync(path)).toBe(false);
    // The file the owner was staged in is not left behind.
    expect(readdirSync(join(stateDir, "cloud-auth")).filter((name) => name.includes(".new-"))).toEqual([]);
  });

  test("CX-B24 (the lock a waiter can see always names its owner): the lock file is complete from the moment it exists", async () => {
    const env = { ...process.env, RAVI_STATE_DIR: stateDir };
    const path = cloudRefreshLockPath(env);
    let content = "";
    await withCloudRefreshLock(
      async () => {
        content = readFileSync(path, "utf8");
      },
      { env },
    );
    expect(content.startsWith(`${process.pid} `)).toBe(true);
    expect(content.length).toBeGreaterThan(`${process.pid} `.length);
  });

  // N1 of 7013052: a file system with no hard links must not stop every renewal of the machine.
  test("N1 (a file system with no hard links): the lock is taken the older way, still excludes another holder, and is released", async () => {
    const env = { ...process.env, RAVI_STATE_DIR: stateDir };
    const path = cloudRefreshLockPath(env);
    setCloudRefreshLockLinkForTests(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const holder = withCloudRefreshLock(
      async () => {
        entered = true;
        await held;
      },
      { env },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(entered).toBe(true);
    expect(readFileSync(path, "utf8").startsWith(`${process.pid} `)).toBe(true);
    // Another holder does not get in while the first one holds it.
    await expect(withCloudRefreshLock(async () => undefined, { env, timeoutMs: 200 })).rejects.toMatchObject({
      code: "SERVER_UNAVAILABLE",
      retryable: true,
    });
    release();
    await holder;
    expect(existsSync(path)).toBe(false);
  });

  test("N1 (another failure of the link, not a missing feature): the lock is refused with the code, not taken", async () => {
    const env = { ...process.env, RAVI_STATE_DIR: stateDir };
    setCloudRefreshLockLinkForTests(() => {
      throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    });
    let ran = false;
    await expect(
      withCloudRefreshLock(
        async () => {
          ran = true;
        },
        { env },
      ),
    ).rejects.toMatchObject({ code: "SERVER_UNAVAILABLE", retryable: false });
    expect(ran).toBe(false);
  });

  // CX-B24 of 50002c5 (the Codex lens): what a waiter does to the lock FILE (moves it aside and does not give it back where there are
  // no hard links; or reads it as old) must never let a second process into the renewal while the first one is still in it.
  const holdWhile = async (
    env: NodeJS.ProcessEnv,
    damage: (lockPath: string) => void,
  ): Promise<{ maxInside: number; intruderRan: boolean; intruderError: unknown; afterRelease: boolean }> => {
    const path = cloudRefreshLockPath(env);
    let inside = 0;
    let maxInside = 0;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withCloudRefreshLock(
      async () => {
        inside += 1;
        maxInside = Math.max(maxInside, inside);
        await held;
        inside -= 1;
      },
      { env },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    damage(path);
    let intruderRan = false;
    let intruderError: unknown = null;
    try {
      await withCloudRefreshLock(
        async () => {
          intruderRan = true;
          inside += 1;
          maxInside = Math.max(maxInside, inside);
          inside -= 1;
        },
        { env, timeoutMs: 400 },
      );
    } catch (error) {
      intruderError = error;
    }
    release();
    await first;
    let afterRelease = false;
    await withCloudRefreshLock(
      async () => {
        afterRelease = true;
      },
      { env },
    );
    return { maxInside, intruderRan, intruderError, afterRelease };
  };

  test("CX-B24 (no hard links; a waiter moved the lock file aside and could not give it back): the second process does not enter while the first one is inside, and enters once it leaves", async () => {
    const env = { ...process.env, RAVI_STATE_DIR: stateDir };
    setCloudRefreshLockLinkForTests(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });
    const result = await holdWhile(env, (lockPath) => {
      expect(readFileSync(lockPath, "utf8").startsWith(`${process.pid} `)).toBe(true);
      unlinkSync(lockPath);
    });
    expect(result.intruderRan).toBe(false);
    expect(result.intruderError).toMatchObject({ code: "SERVER_UNAVAILABLE", retryable: true });
    expect(result.maxInside).toBe(1);
    expect(result.afterRelease).toBe(true);
  });

  test("CX-B24 (hard links; a waiter read the lock as older than the stale limit between its inspection and its removal): the second process does not enter while the first one is inside, and enters once it leaves", async () => {
    const env = { ...process.env, RAVI_STATE_DIR: stateDir };
    const result = await holdWhile(env, (lockPath) => {
      const old = new Date(Date.now() - 600_000);
      utimesSync(lockPath, old, old);
    });
    expect(result.intruderRan).toBe(false);
    expect(result.intruderError).toMatchObject({ code: "SERVER_UNAVAILABLE", retryable: true });
    expect(result.maxInside).toBe(1);
    expect(result.afterRelease).toBe(true);
  });

  // CX-B24 of 7013052 (the alternative lock path, no hard links): a creator suspended after it created the lock and before it wrote
  // the owner must not go on once a waiter took the (ownerless, old) lock away and replaced it with its own.
  test("CX-B24 (no hard links, the creator is suspended after creating the lock): a waiter that took the old ownerless lock away holds it, and the creator does not run", async () => {
    const env = { ...process.env, RAVI_STATE_DIR: stateDir };
    const path = cloudRefreshLockPath(env);
    setCloudRefreshLockLinkForTests(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });
    const intruder = `${process.pid} intruder-owner`;
    setCloudRefreshLockFallbackHookForTests((lockPath) => {
      setCloudRefreshLockFallbackHookForTests(null);
      // The creator is suspended for longer than the grace of an ownerless lock: a waiter judges it by age, takes it away, and takes the lock.
      const old = new Date(Date.now() - 60_000);
      utimesSync(lockPath, old, old);
      expect(breakStaleCloudRefreshLock(lockPath, 120_000)).toBe(true);
      writeFileSync(lockPath, intruder, { flag: "wx", mode: 0o600 });
    });
    let ran = false;
    await expect(
      withCloudRefreshLock(
        async () => {
          ran = true;
        },
        { env, timeoutMs: 300 },
      ),
    ).rejects.toMatchObject({ code: "SERVER_UNAVAILABLE", retryable: true });
    expect(ran).toBe(false);
    // The waiter's lock is untouched: the creator took nothing away and wrote nothing into it.
    expect(readFileSync(path, "utf8")).toBe(intruder);
  });

  // CX-B24 of 7013052 (third lens): a creator delayed between staging its owner and publishing the lock (a stop, a loaded machine)
  // must not publish a lock that already looks as old as the stale limit.
  test("CX-B24 (a creator delayed 300 s before it publishes): the lock is dated from its publication, another process does not take it away while the creator runs, and the creator runs once", async () => {
    const env = { ...process.env, RAVI_STATE_DIR: stateDir };
    const path = cloudRefreshLockPath(env);
    setCloudRefreshLockPublishHookForTests((_lockPath, staged) => {
      setCloudRefreshLockPublishHookForTests(null);
      // The creator is delayed here: what it staged is 300 s old when it resumes and publishes.
      const old = new Date(Date.now() - 300_000);
      utimesSync(staged, old, old);
    });
    let runs = 0;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const creator = withCloudRefreshLock(
      async () => {
        runs += 1;
        await held;
      },
      { env },
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(runs).toBe(1);
    // The lock is dated from its publication.
    expect(Date.now() - statSync(path).mtimeMs).toBeLessThan(5_000);
    // Another process arriving now (before any heartbeat) finds a live lock and does not take it away.
    let intruderRuns = 0;
    await expect(
      withCloudRefreshLock(
        async () => {
          intruderRuns += 1;
        },
        { env, timeoutMs: 300 },
      ),
    ).rejects.toMatchObject({ code: "SERVER_UNAVAILABLE", retryable: true });
    expect(intruderRuns).toBe(0);
    release();
    await creator;
    expect(runs).toBe(1);
    expect(existsSync(path)).toBe(false);
  });
});
