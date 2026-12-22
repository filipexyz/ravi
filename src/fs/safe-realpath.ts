/**
 * Filesystem reads that cannot be parked by a named pipe.
 *
 * Under Bun, `realpathSync` (and `.native`) BLOCK the whole process when the final path
 * component is a FIFO, and so does a plain `open`/`readFileSync` on one. The daemon takes
 * path arguments from callers (a held contact turn can `mkfifo` one inside its own workspace
 * or session temp), so any such call on a caller path is a denial of service. Everything that
 * resolves or reads a path that may come from a caller goes through this module:
 *
 * - {@link safeRealpathSync}: the native `realpathSync` with a guard in front: a `stat` (never opens)
 *   names the final target, and a special file (FIFO, socket, character or block device) is never
 *   handed to the blocking call; its directory is resolved and the special name kept.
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
import { lstat, readlink, realpath as realpathAsync, stat } from "node:fs/promises";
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

function elooped(path: string): NodeJS.ErrnoException {
  const error = new Error(`ELOOP: too many symbolic links encountered, realpath '${path}'`) as NodeJS.ErrnoException;
  error.code = "ELOOP";
  return error;
}

/**
 * The path of something whose final target is a special file, WITHOUT asking the native `realpath` about that file (it
 * opens what it resolves and parks on a pipe). The symlink chain to it is followed by hand with `lstat`/`readlink`
 * (bounded); a relative target is relative to the REAL directory that holds the link, and the native call is only ever
 * pointed at directories. Rare path: every regular file and directory goes straight to the native call.
 */
function specialTargetSync(path: string): string {
  let current = resolve(path);
  for (let links = 0; links <= MAX_LINKS; links += 1) {
    if (!lstatSync(current).isSymbolicLink()) return join(realpathSync(dirname(current)), basename(current));
    const target = readlinkSync(current);
    current = isAbsolute(target) ? resolve(target) : resolve(realpathSync(dirname(current)), target);
  }
  throw elooped(path);
}

async function specialTargetAsync(path: string): Promise<string> {
  let current = resolve(path);
  for (let links = 0; links <= MAX_LINKS; links += 1) {
    if (!(await lstat(current)).isSymbolicLink()) return join(await realpathAsync(dirname(current)), basename(current));
    const target = await readlink(current);
    current = isAbsolute(target) ? resolve(target) : resolve(await realpathAsync(dirname(current)), target);
  }
  throw elooped(path);
}

/**
 * `realpathSync` that cannot park on a special file. It IS the native `realpathSync`, with one guard in front: a `stat`
 * (it follows every link and never opens anything, so it cannot block) names the kind of the final target. A regular
 * file, a directory, a missing path or any error goes to the native call, which answers exactly as before (the on-disk
 * spelling, the link semantics, the `ENOENT`/`ENOTDIR`/`ELOOP` codes: no table of ours). Only when the final target is a
 * FIFO, socket or device does the native call stay away from it ({@link specialTargetSync}).
 *
 * Known limit: a regular file swapped for a pipe between the `stat` and the native call still parks the call.
 */
export function safeRealpathSync(path: string): string {
  if (followedSpecialFileKind(path) === null) return realpathSync(path);
  return specialTargetSync(path);
}

/** Async twin of {@link safeRealpathSync}: same guard, same native answer, never opens a special file. */
export async function safeRealpath(path: string): Promise<string> {
  let special = false;
  try {
    special = specialKind(await stat(path)) !== null;
  } catch (error) {
    // no-cause: a path that cannot be examined (missing, no access, a loop) is not a special file; the native call below answers with the real error.
    void error;
  }
  return special ? specialTargetAsync(path) : realpathAsync(path);
}

/**
 * Refuse a FIFO, socket or device (`NOT_A_REGULAR_FILE`) BEFORE the caller opens the path, with a `stat` that follows links
 * and never opens. For a reader that must keep its own open/read calls (a descriptor it hands around, or a test double for
 * them): the type is checked here, the caller reads as before. A file swapped for a pipe after this check is the declared limit.
 */
export function assertNotSpecialFile(path: string): void {
  const kind = followedSpecialFileKind(path);
  if (kind) throw new NotARegularFileError(path, kind);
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
