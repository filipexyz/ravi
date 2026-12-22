import { randomBytes } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import { CloudAuthError } from "./errors.js";

/**
 * How long a refresh waits for another local process that is refreshing the
 * same Console login. A refresh is one HTTP call; the wait covers a slow
 * Console and a loaded machine.
 */
export const CLOUD_REFRESH_LOCK_TIMEOUT_MS = 45_000;
/** A lock older than this, or whose holder is gone, is taken away. */
export const CLOUD_REFRESH_LOCK_STALE_MS = 120_000;
/**
 * A lock file with no owner written yet is a lock being taken, not a dead one, for this long. This version never leaves one (it
 * publishes the lock with its owner already written, see `withCloudRefreshLock`), but a version that created the file first and
 * wrote the owner after can leave one when it dies between the two steps; after this time it is taken away like any stale lock.
 */
export const CLOUD_REFRESH_LOCK_OWNER_GRACE_MS = 5_000;
/**
 * While the lock is held its file is touched this often, so a holder that is
 * alive and still refreshing (a slow Console, a loaded machine) is never
 * judged stale by age.
 */
export const CLOUD_REFRESH_LOCK_HEARTBEAT_MS = 15_000;
const LOCK_RETRY_MS = 25;

export interface CloudRefreshLockOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  staleMs?: number;
  heartbeatMs?: number;
}

export function cloudRefreshLockPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "cloud-auth", "refresh.lock");
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // no-cause: EPERM means the process exists under another user; anything else means it is gone.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface LockSnapshot {
  content: string;
  ino: number;
  dev: number;
  mtimeMs: number;
}

function snapshotLock(path: string): LockSnapshot | null {
  try {
    const before = statSync(path);
    const content = readFileSync(path, "utf8");
    const after = statSync(path);
    if (before.ino !== after.ino || before.dev !== after.dev) return null;
    return { content, ino: after.ino, dev: after.dev, mtimeMs: after.mtimeMs };
  } catch {
    // no-cause: the lock went away while it was read; the caller simply tries again.
    return null;
  }
}

/** Test seam: runs after the lock's owner was written aside and before the lock is published (the moment a creator can be suspended in). */
let beforeLockPublish: ((path: string) => void) | null = null;

export function setCloudRefreshLockPublishHookForTests(hook: ((path: string) => void) | null): void {
  beforeLockPublish = hook;
}

/** Test seam: runs after a lock was judged stale and before it is taken away. */
let beforeStaleLockRemoval: ((path: string) => void) | null = null;

export function setCloudRefreshStaleLockHookForTests(hook: ((path: string) => void) | null): void {
  beforeStaleLockRemoval = hook;
}

/**
 * Remove a lock whose holder is gone or that is older than the stale limit.
 * True when the caller should try to take the lock again. Same algorithm as
 * the MCP credential lock: the judged file is moved aside and discarded only
 * when it is still the same file, so a live lock is never taken away.
 */
export function breakStaleCloudRefreshLock(path: string, staleMs: number): boolean {
  const seen = snapshotLock(path);
  if (!seen) return true;
  const pid = Number.parseInt(seen.content.split(" ")[0] ?? "", 10);
  const age = Date.now() - seen.mtimeMs;
  // A lock file that has no owner written yet is a live lock being taken, not a dead one, but only for a moment: it is judged by its
  // age alone (never by an owner that is not there to be asked), and a short one, so a holder that died before writing its owner
  // does not block every renewal of the machine for the whole stale limit.
  const ownerNotWrittenYet = seen.content.trim() === "";
  if (ownerNotWrittenYet ? age < CLOUD_REFRESH_LOCK_OWNER_GRACE_MS : age < staleMs && processAlive(pid)) return false;
  beforeStaleLockRemoval?.(path);
  const aside = `${path}.stale-${randomBytes(8).toString("hex")}`;
  try {
    renameSync(path, aside);
  } catch {
    // no-cause: another waiter moved or removed it first; try to take the lock again.
    return true;
  }
  let moved: LockSnapshot | null = null;
  try {
    const stat = statSync(aside);
    moved = { content: readFileSync(aside, "utf8"), ino: stat.ino, dev: stat.dev, mtimeMs: stat.mtimeMs };
  } catch {
    // no-cause: a file that cannot be compared is put back below, as a live lock would be.
    moved = null;
  }
  if (moved && moved.ino === seen.ino && moved.dev === seen.dev && moved.content === seen.content) {
    try {
      unlinkSync(aside);
    } catch {
      // no-cause: the stale lock is out of the way either way.
    }
    return true;
  }
  try {
    linkSync(aside, path);
  } catch {
    // no-cause: a new lock took the path meanwhile; its owner holds it.
  }
  try {
    unlinkSync(aside);
  } catch {
    // no-cause: nothing else is left to clean up.
  }
  return false;
}

/**
 * Run `fn` while holding the machine-wide lock of the Console login refresh.
 * The lock is a file created exclusively in the state directory, shared by the
 * daemon, the channel runner, apps and one-off CLI commands, so only one of
 * them rotates the refresh token at a time. The Console rotates the refresh
 * token on every use and revokes the whole login when an old one comes back
 * more than two minutes later; two processes refreshing with the same token is
 * how the login was lost (02/12).
 */
export async function withCloudRefreshLock<T>(fn: () => Promise<T>, options: CloudRefreshLockOptions = {}): Promise<T> {
  const env = options.env ?? process.env;
  const path = cloudRefreshLockPath(env);
  const owner = `${process.pid} ${randomBytes(8).toString("hex")}`;
  const timeoutMs = options.timeoutMs ?? CLOUD_REFRESH_LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const staleMs = options.staleMs ?? CLOUD_REFRESH_LOCK_STALE_MS;
  try {
    mkdirSync(join(getRaviStateDir(env), "cloud-auth"), { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new CloudAuthError(
      "SERVER_UNAVAILABLE",
      `The Console login refresh lock directory could not be created: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}.`,
      { cause: error, retryable: false },
    );
  }
  for (;;) {
    // The lock is PUBLISHED, never created and filled in: its owner is written to a file of its own first and that file is linked
    // to the lock path in one step, which fails if the path exists. A lock file anyone can see therefore always names its owner,
    // so a waiter never judges (and takes away) the lock of a creator that was merely suspended between creating and writing it.
    const staged = `${path}.new-${randomBytes(8).toString("hex")}`;
    try {
      writeFileSync(staged, owner, { flag: "wx", mode: 0o600 });
      beforeLockPublish?.(path);
      linkSync(staged, path);
      break;
    } catch (error) {
      // no-cause: EEXIST only says the lock is held (the wait is reported, not the errno); other codes are forwarded below.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw new CloudAuthError(
          "SERVER_UNAVAILABLE",
          `The Console login refresh lock could not be taken: ${code ?? "unknown error"}.`,
          { cause: error, retryable: false },
        );
      }
      if (breakStaleCloudRefreshLock(path, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw new CloudAuthError(
          "SERVER_UNAVAILABLE",
          `Another local process has been refreshing the Console login for ${Math.round(timeoutMs / 1000)}s; retry, and the newest stored login is used.`,
          { retryable: true },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    } finally {
      try {
        unlinkSync(staged);
      } catch {
        // no-cause: the staged file was never written, or is gone; the lock itself is the linked name.
      }
    }
  }
  const heartbeat = setInterval(() => {
    try {
      if (readFileSync(path, "utf8") === owner) {
        const now = new Date();
        utimesSync(path, now, now);
      }
    } catch {
      // no-cause: the lock was taken away meanwhile; the holder finds out when it releases it.
    }
  }, options.heartbeatMs ?? CLOUD_REFRESH_LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    try {
      if (readFileSync(path, "utf8") === owner) unlinkSync(path);
    } catch {
      // no-cause: the lock was broken as stale meanwhile; nothing of ours is left to remove.
    }
  }
}
