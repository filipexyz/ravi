/**
 * Filesystem reads that cannot be parked by a named pipe.
 *
 * Under Bun, `realpathSync` (and `.native`) BLOCK the whole process when the final path
 * component is a FIFO, and so does a plain `open`/`readFileSync` on one. The daemon takes
 * path arguments from callers (a held contact turn can `mkfifo` one inside its own workspace
 * or session temp), so any such call on a caller path is a denial of service. Everything that
 * resolves or reads a path that may come from a caller goes through this module:
 *
 * - {@link safeRealpathSync}: `realpathSync` that never touches a special file (FIFO, socket,
 *   character or block device) with the blocking call; it resolves the directory and keeps
 *   the special final name.
 * - {@link assertRegularFile}: refuse anything that is not a regular file (`NOT_A_REGULAR_FILE`).
 * - {@link readRegularFileSync}: open with `O_NONBLOCK`, `fstat` the OPEN descriptor (so a path
 *   swapped for a FIFO after a check is still caught), then read that descriptor.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { lstat, readlink, realpath as realpathAsync } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

export const NOT_A_REGULAR_FILE = "NOT_A_REGULAR_FILE";

export class NotARegularFileError extends Error {
  readonly code = NOT_A_REGULAR_FILE;
  readonly path: string;
  constructor(path: string, kind: string) {
    super(
      `${path} is a ${kind}, not a regular file. Pass a regular file (a named pipe or device would block the daemon).`,
    );
    this.name = "NotARegularFileError";
    this.path = path;
  }
}

type SpecialKind = "named pipe (FIFO)" | "socket" | "character device" | "block device";

function specialKind(stats: {
  isFIFO(): boolean;
  isSocket(): boolean;
  isCharacterDevice(): boolean;
  isBlockDevice(): boolean;
}): SpecialKind | null {
  if (stats.isFIFO()) return "named pipe (FIFO)";
  if (stats.isSocket()) return "socket";
  if (stats.isCharacterDevice()) return "character device";
  if (stats.isBlockDevice()) return "block device";
  return null;
}

/** The kind of special file the path itself names (symlinks NOT followed), or null. */
export function specialFileKind(path: string): SpecialKind | null {
  try {
    return specialKind(lstatSync(path));
  } catch (error) {
    // no-cause: a path that cannot be examined (missing, no access) is simply not a special file; the caller's own open reports the real error.
    void error;
    return null;
  }
}

/** The kind of special file the path names AFTER following symlinks, or null (also null when it does not exist). `stat` never opens, so it cannot park on a pipe. */
export function followedSpecialFileKind(path: string): SpecialKind | null {
  try {
    return specialKind(statSync(path));
  } catch (error) {
    // no-cause: a path that cannot be examined (missing, no access) is simply not a special file; the caller's own open reports the real error.
    void error;
    return null;
  }
}

const MAX_LINKS = 40;

function elooped(path: string): NodeJS.ErrnoException {
  const error = new Error(`ELOOP: too many symbolic links encountered, realpath '${path}'`) as NodeJS.ErrnoException;
  error.code = "ELOOP";
  return error;
}

/**
 * Where a symlink points, the way the OS reads it, with every `..` already folded PHYSICALLY.
 *
 * A relative target is relative to the REAL directory that holds the link (`realDir`), never to the lexical spelling of
 * the path: a directory in the middle can itself be a symlink of a different depth. And a `..` that follows a
 * directory-symlink inside the target must go up from the directory the link points to, not from its name, so neither
 * `path.resolve` nor the runtime's own path handling can be trusted to fold it: each `..` resolves the prefix
 * accumulated so far and then takes its parent. `resolvePrefix` is the (shared-budget) walk of the caller.
 * What remains has no `.` or `..`, so `join` on plain names is exact.
 */
function foldTarget(realDir: string, target: string, resolvePrefix: (prefix: string) => string): string {
  let acc = isAbsolute(target) ? sep : realDir;
  for (const segment of target.split(sep)) {
    if (segment === "" || segment === ".") continue;
    acc = segment === ".." ? dirname(resolvePrefix(acc)) : join(acc, segment);
  }
  return acc;
}

async function foldTargetAsync(
  realDir: string,
  target: string,
  resolvePrefix: (prefix: string) => Promise<string>,
): Promise<string> {
  let acc = isAbsolute(target) ? sep : realDir;
  for (const segment of target.split(sep)) {
    if (segment === "" || segment === ".") continue;
    acc = segment === ".." ? dirname(await resolvePrefix(acc)) : join(acc, segment);
  }
  return acc;
}

function enotdir(path: string): NodeJS.ErrnoException {
  const error = new Error(`ENOTDIR: not a directory, realpath '${path}'`) as NodeJS.ErrnoException;
  error.code = "ENOTDIR";
  return error;
}

/**
 * The walk; `budget` is shared with the nested prefix walks so a link that points through itself ends in ELOOP.
 *
 * The INPUT path is folded the same physical way as a link target (a `..` after a directory-symlink goes up from the
 * directory the link points to, as the shell and `open` do), starting from the real working directory.
 *
 * A final component that is not a symlink is returned as `real(parent)/name` and the native call never touches it: a
 * regular file swapped for a pipe between the `lstat` and a native `realpath` of that same name would otherwise park the
 * process. Only `native` (the case-canonicalizing variant, used on an already physical path) still asks the OS about the
 * final component itself.
 */
function walkSync(path: string, real: (p: string) => string, native: boolean, budget: { left: number }): string {
  const directoryPrefix = (prefix: string): string => {
    const resolved = walkSync(prefix, real, native, budget);
    if (!lstatSync(resolved).isDirectory()) throw enotdir(prefix);
    return resolved;
  };
  let current = foldTarget(process.cwd(), path, directoryPrefix);
  for (;;) {
    const stats = lstatSync(current);
    if (stats.isSymbolicLink()) {
      if (budget.left-- <= 0) throw elooped(path);
      current = foldTarget(real(dirname(current)), readlinkSync(current), directoryPrefix);
      continue;
    }
    if (native && !specialKind(stats)) return real(current);
    return join(real(dirname(current)), basename(current));
  }
}

async function walkAsync(path: string, budget: { left: number }): Promise<string> {
  const directoryPrefix = async (prefix: string): Promise<string> => {
    const resolved = await walkAsync(prefix, budget);
    if (!(await lstat(resolved)).isDirectory()) throw enotdir(prefix);
    return resolved;
  };
  let current = await foldTargetAsync(process.cwd(), path, directoryPrefix);
  for (;;) {
    const stats = await lstat(current);
    if (stats.isSymbolicLink()) {
      if (budget.left-- <= 0) throw elooped(path);
      current = await foldTargetAsync(await realpathAsync(dirname(current)), await readlink(current), directoryPrefix);
      continue;
    }
    return join(await realpathAsync(dirname(current)), basename(current));
  }
}

/**
 * `realpathSync` that does not block on a special file. A symlink chain is walked by hand with
 * `lstat`/`readlink` (bounded by one budget of {@link MAX_LINKS} links, nested walks included); only a final component
 * that is a regular file or directory goes through the native `realpath`. A special final component keeps its name
 * under the real directory. Missing paths throw `ENOENT` exactly as `realpathSync` does. Both the INPUT path and every link
 * TARGET are read physically (see {@link foldTarget}): a `..` after a directory-symlink goes up from the real directory,
 * which is what the shell and `open` do (the native call folds it textually).
 */
export function safeRealpathSync(path: string, options: { native?: boolean } = {}): string {
  const real = options.native ? realpathSync.native : realpathSync;
  return walkSync(path, real, Boolean(options.native), { left: MAX_LINKS });
}

/** Async twin of {@link safeRealpathSync}: same walk, same result, never parks on a special file. */
export async function safeRealpath(path: string): Promise<string> {
  return walkAsync(path, { left: MAX_LINKS });
}

/** Refuse anything that is not a regular file (directories included); follows symlinks. */
export function assertRegularFile(path: string): void {
  const resolved = safeRealpathSync(path);
  const stats = lstatSync(resolved);
  const special = specialKind(stats);
  if (special) throw new NotARegularFileError(path, special);
  if (!stats.isFile()) throw new NotARegularFileError(path, stats.isDirectory() ? "directory" : "non-regular file");
}

/**
 * Open a file for reading without ever blocking and return the descriptor: open
 * `O_RDONLY | O_NONBLOCK`, `fstat` the OPEN descriptor and refuse a non-regular file
 * (`NOT_A_REGULAR_FILE`; the descriptor is closed before the throw). Checking the descriptor,
 * not the path, is what catches a path swapped for a FIFO after an earlier check. The caller
 * owns (and must close) the returned descriptor.
 */
export function openRegularFileSync(path: string): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    const special = specialKind(stats);
    if (special) throw new NotARegularFileError(path, special);
    if (!stats.isFile()) throw new NotARegularFileError(path, stats.isDirectory() ? "directory" : "non-regular file");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * Read a regular file without ever blocking: refuse a special file by `stat` before the first
 * `open` (opening a device can have side effects; a socket would fail with an unrelated error),
 * then {@link openRegularFileSync} checks the open descriptor, then read that same descriptor.
 */
export function readRegularFileSync(path: string): Buffer;
export function readRegularFileSync(path: string, encoding: BufferEncoding): string;
export function readRegularFileSync(path: string, encoding?: BufferEncoding): Buffer | string {
  const before = specialKind(statSync(path));
  if (before) throw new NotARegularFileError(path, before);
  const fd = openRegularFileSync(path);
  try {
    return encoding ? readFileSync(fd, encoding) : readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
