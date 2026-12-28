/**
 * The kernel lock of the saved logins: an advisory `flock` on a file of the state directory, taken with `bun:ffi`.
 *
 * Why the kernel: every earlier design decided "the holder is gone" by looking (a pid, a start time, a nonce in an owner
 * file) and then acted on what it had seen, and every such look-then-act can be overtaken (a holder that releases between
 * the look and the act, a pid that is recycled, a breaker that sleeps). `flock` has no look-then-act: the lock is the
 * kernel's, it is released by the kernel when the last descriptor of the open file description closes, and nobody ever
 * breaks it, replaces it by age or signals anything.
 *
 * A secret-store helper started under the lock inherits the descriptor (its descriptor 3). The lock is then held by the
 * description, so it outlives the holder for as long as the helper lives (a prompt waiting for an answer) and is freed by
 * the kernel the moment the helper ends. `release()` only CLOSES the descriptor: an `LOCK_UN` would free the description
 * for every process that inherited it.
 */
import { closeSync, constants, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { dlopen } from "bun:ffi";
import { logger } from "../utils/logger.js";

const log = logger.child("cloud-auth:store-lock");

const LOCK_EX = 2;
const LOCK_NB = 4;

type Flock = (fd: number, operation: number) => number;

let flockFn: Flock | null | undefined;

function loadFlock(): Flock | null {
  if (flockFn !== undefined) return flockFn;
  const libraries =
    process.platform === "darwin"
      ? ["libSystem.B.dylib"]
      : ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"];
  for (const library of libraries) {
    try {
      const lib = dlopen(library, { flock: { args: ["i32", "i32"], returns: "i32" } });
      flockFn = (fd, operation) => lib.symbols.flock(fd, operation) as number;
      return flockFn;
    } catch {
      // no-cause: this library name is not here; the next one is tried, and none means no kernel lock on this system.
    }
  }
  log.warn(
    "The kernel lock (flock) is not available here: changes to the saved logins are not serialized between processes",
  );
  flockFn = null;
  return flockFn;
}

export interface KernelLock {
  /** The descriptor that holds the lock; a helper that inherits it keeps the lock after this process is gone. */
  fd: number;
  /** Closes this process's descriptor. The lock stays held while a process that inherited the description lives. */
  release: () => void;
}

/** Whether a kernel lock can be had on this system at all. */
export function kernelLockAvailable(): boolean {
  return loadFlock() !== null;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Takes the lock on `path`, waiting up to `waitMs`. Returns null when somebody still holds it after that wait. Throws when
 * the lock file cannot be opened (the caller decides what an unusable state directory means).
 */
export function acquireKernelLock(path: string, waitMs: number): KernelLock | null {
  const flock = loadFlock();
  if (!flock) throw new Error("kernel lock unavailable");
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (flock(fd, LOCK_EX | LOCK_NB) === 0) {
      try {
        // Informative only (the busy error names it): the decision never reads this.
        ftruncateSync(fd, 0);
        writeSync(fd, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`, 0);
      } catch {
        // no-cause: the note is only for messages; the lock is held either way.
      }
      let closed = false;
      return {
        fd,
        release: () => {
          // Once: a second close of the same number could close the descriptor of whoever got that number since.
          if (closed) return;
          closed = true;
          try {
            closeSync(fd);
          } catch {
            // no-cause: the descriptor is already closed by the process itself (nothing is left to close), and a close error cannot change the lock.
          }
        },
      };
    }
    if (Date.now() >= deadline) {
      closeSync(fd);
      return null;
    }
    sleepSync(15);
  }
}

/** The pid the last holder wrote (informative: a helper may be the one that still holds it). */
export function readLockNote(path: string): { pid: number } | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
    return Number.isInteger(parsed.pid) && (parsed.pid as number) > 0 ? { pid: parsed.pid as number } : null;
  } catch {
    // no-cause: no readable note; the message simply does not name a pid.
    return null;
  }
}
