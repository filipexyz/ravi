/**
 * Runtime tree: the liveness mark a provider runtime leaves for the commands its
 * tools start.
 *
 * Why (05/12/2026): a `bun test` started with `( ... ) &` inside a Bash tool call
 * spun at 83% CPU for 5h45 after the runtime that started it was gone. The jobs
 * wrapper (`src/jobs/ravi-jobs-exec.sh`) runs every wrapped Bash call in its own
 * process group under a watchdog; this module tells that watchdog whether the
 * runtime that owns the call is still alive.
 *
 * Contract:
 * - each runtime start mints a random token, exported to the runtime process as
 *   `RAVI_RUNTIME_TREE` (every command its tools start inherits it);
 * - while the runtime lives, `<state>/runtime-trees/<token>` exists;
 * - when the runtime ends for any reason the file is removed, and the watchdog of
 *   each still-running tool call of that runtime ends its process group
 *   (TERM, then KILL), except a call already detached as a Ravi job, which keeps
 *   its own deadline;
 * - at daemon boot every file whose daemon is no longer alive is removed, so the
 *   tool calls of runtimes from the previous daemon are ended too.
 *
 * The daemon never signals a process itself: only the watchdog of a call ends
 * that call's own process group, which it created and has watched since the
 * command started. A process outside Ravi never carries the group, so it is
 * never touched.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import { logger } from "../utils/logger.js";

const log = logger.child("runtime:tree");

/** Env var read by the jobs wrapper (`ravi-jobs-exec.sh`). */
export const RUNTIME_TREE_ENV = "RAVI_RUNTIME_TREE";

/** Directory of live runtime marks, relative to the state dir. The wrapper builds the same path. */
export const RUNTIME_TREE_DIRNAME = "runtime-trees";

/** Token shape the wrapper accepts: anything else is ignored there (no path traversal). */
export const RUNTIME_TREE_TOKEN_PATTERN = /^rt_[0-9a-f]{32}$/;
const RUNTIME_TREE_PARTIAL_PATTERN = /^rt_[0-9a-f]{32}\.partial-([0-9]+)$/;

export interface RuntimeTreeMark {
  token: string;
  /** Removes the mark. Idempotent. */
  release(reason: string): void;
}

export function runtimeTreeDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), RUNTIME_TREE_DIRNAME);
}

/**
 * Mints the mark of one runtime start. A mark that cannot be written returns no
 * token: the runtime then starts without it and its tool calls keep only the
 * wrapper's deadline (the safe side: nothing is ended early).
 */
export function mintRuntimeTree(
  owner: { sessionName: string; provider?: string },
  options: { env?: NodeJS.ProcessEnv; daemonPid?: number } = {},
): RuntimeTreeMark | null {
  const dir = runtimeTreeDir(options.env);
  const token = `rt_${randomBytes(16).toString("hex")}`;
  const path = join(dir, token);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Written beside and renamed into place: a reader (boot reconciliation of another
    // daemon on the same state dir, the wrapper's existence check) never sees a partial mark.
    const partial = `${path}.partial-${process.pid}`;
    writeFileSync(
      partial,
      `${JSON.stringify({
        sessionName: owner.sessionName,
        provider: owner.provider ?? null,
        daemonPid: options.daemonPid ?? process.pid,
        startedAt: new Date().toISOString(),
      })}\n`,
      { mode: 0o600 },
    );
    renameSync(partial, path);
  } catch (error) {
    log.warn("Runtime tree mark not written; tool calls keep only the wrapper deadline", {
      sessionName: owner.sessionName,
      error,
    });
    return null;
  }
  let released = false;
  return {
    token,
    release(reason: string) {
      if (released) return;
      released = true;
      try {
        rmSync(path, { force: true });
        log.debug("Runtime tree released", { sessionName: owner.sessionName, reason });
      } catch (error) {
        log.warn("Runtime tree mark not removed; its tool calls end at the wrapper deadline", {
          sessionName: owner.sessionName,
          reason,
          error,
        });
      }
    },
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // no-cause: ESRCH is gone; EPERM is a process of another user, which is not a daemon of this state dir.
    return false;
  }
}

/**
 * Boot reconciliation: removes the marks of runtimes whose daemon is gone (the
 * previous daemon, or one that crashed). Their tool calls' watchdogs see the mark
 * missing and end those process groups. A mark of a live daemon (another daemon on
 * the same state dir) is kept. A mark that cannot be read is treated as stale.
 */
export function reconcileRuntimeTreesAtBoot(
  options: { env?: NodeJS.ProcessEnv; currentPid?: number; isAlive?: (pid: number) => boolean } = {},
): { removed: number; kept: number } {
  const dir = runtimeTreeDir(options.env);
  const currentPid = options.currentPid ?? process.pid;
  const isAlive = options.isAlive ?? isProcessAlive;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { removed: 0, kept: 0 };
    throw new Error(`Could not read the runtime tree dir ${dir}`, { cause: error });
  }
  let removed = 0;
  let kept = 0;
  for (const name of names) {
    // A mark whose writer died between the write and the rename: removed when its writer is gone.
    const partial = RUNTIME_TREE_PARTIAL_PATTERN.exec(name);
    if (partial) {
      const writerPid = Number(partial[1]);
      if (writerPid !== currentPid && isAlive(writerPid)) {
        kept++;
      } else {
        rmSync(join(dir, name), { force: true });
        removed++;
      }
      continue;
    }
    if (!RUNTIME_TREE_TOKEN_PATTERN.test(name)) continue;
    const path = join(dir, name);
    let daemonPid = 0;
    try {
      daemonPid = Number(JSON.parse(readFileSync(path, "utf8")).daemonPid) || 0;
    } catch {
      // no-cause: an unreadable mark has no live owner to protect; it is removed below.
      daemonPid = 0;
    }
    if (daemonPid > 0 && daemonPid !== currentPid && isAlive(daemonPid)) {
      kept++;
      continue;
    }
    rmSync(path, { force: true });
    removed++;
  }
  if (removed > 0) {
    log.info("Runtime tree marks of ended runtimes removed at boot; their tool calls are ended", { removed, kept });
  }
  return { removed, kept };
}
