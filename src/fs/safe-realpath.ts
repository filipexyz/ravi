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
  readdirSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import { dirname, isAbsolute, join, sep } from "node:path";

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

function enotdir(path: string): NodeJS.ErrnoException {
  const error = new Error(`ENOTDIR: not a directory, realpath '${path}'`) as NodeJS.ErrnoException;
  error.code = "ENOTDIR";
  return error;
}

/**
 * The segments still to walk, innermost first, so `pop()` takes the next one. A relative path starts under the working
 * directory, whose own segments go through the same walk. Nothing is folded textually.
 */
function pendingSegments(path: string): string[] {
  const segments = isAbsolute(path) ? path.split(sep) : [...process.cwd().split(sep), ...path.split(sep)];
  return segments.reverse();
}

/**
 * The on-disk spelling of `name` inside `parent` (what the native `realpath` returns on a case-insensitive volume), read from
 * the directory listing: nothing opens the file, so a regular file swapped for a pipe cannot park it. An exact entry wins
 * (also on a case-sensitive volume); otherwise the one entry that matches ignoring case; otherwise the name as given.
 */
function pickSpelling(entries: string[], name: string): string {
  if (entries.includes(name)) return name;
  // Case-insensitive volumes keep the spelling that was written, and APFS keeps the Unicode form it was given: compare
  // folded (NFC, lower case) on both sides and accept only an unambiguous match.
  const fold = (value: string): string => value.normalize("NFC").toLowerCase();
  const wanted = fold(name);
  const matches = entries.filter((entry) => fold(entry) === wanted);
  return matches.length === 1 ? matches[0]! : name;
}

function canonicalName(parent: string, name: string): string {
  try {
    return pickSpelling(readdirSync(parent), name);
  } catch (error) {
    // no-cause: a listing that cannot be read leaves the name as given; the caller already proved the entry exists with lstat.
    void error;
    return name;
  }
}

async function canonicalNameAsync(parent: string, name: string): Promise<string> {
  try {
    return pickSpelling(await readdir(parent), name);
  } catch (error) {
    // no-cause: a listing that cannot be read leaves the name as given; the caller already proved the entry exists with lstat.
    void error;
    return name;
  }
}

/**
 * `realpathSync` that cannot park on a special file, because it NEVER calls the native `realpath`: the whole path is walked
 * by hand, one component at a time, with `lstat` (which never opens) and `readlink`. Every step looks at one name inside
 * a directory that is already physical, so there is no moment where the OS is asked to open something that a concurrent
 * process may have replaced with a pipe: at worst the answer is stale, never a hang.
 *
 * It reads the path the way the shell and `open` do: a relative link target is relative to the REAL directory that holds
 * the link, a `..` goes up from the directory the walk is physically in (so `dirlink/..` leaves the link's TARGET, not
 * the link's parent), and `.`, `..` or a trailing separator after a regular file fail with `ENOTDIR`. One budget of
 * {@link MAX_LINKS} links bounds the walk (`ELOOP`). Each name takes its ON-DISK spelling from the directory listing
 * (what matters on a case-insensitive volume, where the native call returns the written spelling and the refusal lists
 * compare text), so there is one resolution and no mode. Missing paths throw `ENOENT`.
 */
export function safeRealpathSync(path: string): string {
  const stack = pendingSegments(path);
  let acc: string = sep;
  let accIsDir = true;
  let links = 0;
  while (stack.length > 0) {
    const segment = stack.pop()!;
    const last = stack.length === 0;
    if (segment === "") {
      if (last && !accIsDir) throw enotdir(path);
      continue;
    }
    if (!accIsDir) throw enotdir(path);
    if (segment === ".") continue;
    if (segment === "..") {
      acc = dirname(acc);
      continue;
    }
    const next = join(acc, segment);
    const stats = lstatSync(next);
    if (stats.isSymbolicLink()) {
      links += 1;
      if (links > MAX_LINKS) throw elooped(path);
      const target = readlinkSync(next);
      if (isAbsolute(target)) acc = sep;
      stack.push(...target.split(sep).reverse());
      continue;
    }
    acc = join(acc, canonicalName(acc, segment));
    accIsDir = stats.isDirectory();
  }
  return acc;
}

/** Async twin of {@link safeRealpathSync}: same walk, same result, never parks on a special file. */
export async function safeRealpath(path: string): Promise<string> {
  const stack = pendingSegments(path);
  let acc: string = sep;
  let accIsDir = true;
  let links = 0;
  while (stack.length > 0) {
    const segment = stack.pop()!;
    const last = stack.length === 0;
    if (segment === "") {
      if (last && !accIsDir) throw enotdir(path);
      continue;
    }
    if (!accIsDir) throw enotdir(path);
    if (segment === ".") continue;
    if (segment === "..") {
      acc = dirname(acc);
      continue;
    }
    const next = join(acc, segment);
    const stats = await lstat(next);
    if (stats.isSymbolicLink()) {
      links += 1;
      if (links > MAX_LINKS) throw elooped(path);
      const target = await readlink(next);
      if (isAbsolute(target)) acc = sep;
      stack.push(...target.split(sep).reverse());
      continue;
    }
    acc = join(acc, await canonicalNameAsync(acc, segment));
    accIsDir = stats.isDirectory();
  }
  return acc;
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
