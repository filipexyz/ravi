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
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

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

/**
 * `realpathSync` that does not block on a special file. A symlink chain is walked by hand with
 * `lstat`/`readlink` (bounded); only a final component that is a regular file or directory goes
 * through the native `realpath`. A special final component keeps its name under the real
 * directory. Missing paths throw `ENOENT` exactly as `realpathSync` does.
 */
export function safeRealpathSync(path: string, options: { native?: boolean } = {}): string {
  const real = options.native ? realpathSync.native : realpathSync;
  let current = resolve(path);
  for (let links = 0; links <= MAX_LINKS; links += 1) {
    const stats = lstatSync(current);
    if (stats.isSymbolicLink()) {
      const target = readlinkSync(current);
      current = isAbsolute(target) ? resolve(target) : resolve(dirname(current), target);
      continue;
    }
    if (specialKind(stats)) return join(real(dirname(current)), basename(current));
    return real(current);
  }
  const error = new Error(`ELOOP: too many symbolic links encountered, realpath '${path}'`) as NodeJS.ErrnoException;
  error.code = "ELOOP";
  throw error;
}

/** Async twin of {@link safeRealpathSync}: same walk, same result, never parks on a special file. */
export async function safeRealpath(path: string): Promise<string> {
  let current = resolve(path);
  for (let links = 0; links <= MAX_LINKS; links += 1) {
    const stats = await lstat(current);
    if (stats.isSymbolicLink()) {
      const target = await readlink(current);
      current = isAbsolute(target) ? resolve(target) : resolve(dirname(current), target);
      continue;
    }
    if (specialKind(stats)) return join(await realpathAsync(dirname(current)), basename(current));
    return realpathAsync(current);
  }
  const error = new Error(`ELOOP: too many symbolic links encountered, realpath '${path}'`) as NodeJS.ErrnoException;
  error.code = "ELOOP";
  throw error;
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
