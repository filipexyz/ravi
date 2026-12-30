// Evidence about a running legacy Ravi (a global npm/Bun install older than storeHash).
// Its boot receipt cannot say which databases it opened, so the first hop proves the
// binding outside its code. PRIMARY: the files the live process holds open (device and
// inode of every database file). SECONDARY: its live environment composed with the
// state .env exactly as the daemon does at start, with that .env unchanged since the
// boot. Both must agree with the binding the migration will use; any doubt refuses.
import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { applyRaviEnvFile } from "../cli/env-file.js";
import type { RuntimeBootReceipt } from "../runtime-process-identity.js";
import { check } from "./artifact.js";
import { effectiveStores, storeHash } from "./stores.js";

/** `sqlite`: the file starts with the SQLite header (read through the descriptor, not by name). */
export type OpenFile = { path: string; dev: number; ino: number; sqlite?: boolean };
export type LegacyProbe = {
  environ: (pid: number) => NodeJS.ProcessEnv | null;
  openFiles: (pid: number) => OpenFile[] | null;
  /** The kernel start time of the PID; both samples must come from the same life (B7). */
  start?: (pid: number) => string | null;
};

const SQLITE_HEADER = "SQLite format 3\0";

function sqliteHeader(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(16);
    return readSync(fd, buffer, 0, 16, 0) === 16 && buffer.toString("latin1") === SQLITE_HEADER;
  } finally {
    closeSync(fd);
  }
}

/**
 * The SQLite mark of one descriptor the legacy process holds. A descriptor closed meanwhile
 * (ENOENT) is "gone". EINVAL means the kernel refuses any read of that file: tracefs and
 * debugfs files such as `trace_marker`, which every Bun process running as root keeps open,
 * answer that way. A file nothing can read is not a database SQLite uses, so it is not
 * recognized by content; its name and inode are still judged like any other descriptor.
 * Any other failure (permission, I/O) is an incomplete reading and refuses (B7).
 */
export function readSqliteMark(read: () => boolean): boolean | "gone" | null {
  try {
    return read();
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "gone";
    if (code === "EINVAL") return false;
    // no-cause: an unreadable descriptor is an incomplete reading; the caller refuses with its own reason.
    return null;
  }
}

export function procStartTime(pid: number): string | null {
  try {
    return procStart(pid) ?? null;
  } catch {
    // no-cause: a vanished process has no start time; the caller refuses.
    return null;
  }
}

const DATABASE_FILE = /\.db(?:-wal|-shm|-journal)?$/;

function procStart(pid: number) {
  return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()!.split(" ")[19];
}

// Kernel view (Linux). The start time is read before and after, so a reused PID cannot
// lend its environment or descriptors.
export function procEnviron(pid: number): NodeJS.ProcessEnv | null {
  try {
    const before = procStart(pid);
    const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
    if (!before || procStart(pid) !== before) return null;
    const env: NodeJS.ProcessEnv = {};
    for (const entry of raw.split("\0")) {
      const at = entry.indexOf("=");
      if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
    }
    return env;
  } catch {
    // no-cause: an unreadable or vanished process is refused by the caller with its own reason.
    return null;
  }
}

export function procOpenFiles(pid: number): OpenFile[] | null {
  try {
    const before = procStart(pid);
    const dir = `/proc/${pid}/fd`;
    const files: OpenFile[] = [];
    for (const fd of readdirSync(dir)) {
      let path: string;
      let info: ReturnType<typeof statSync>;
      try {
        path = readlinkSync(join(dir, fd));
        info = statSync(join(dir, fd));
      } catch (cause) {
        // A descriptor closed between the listing and the read is not an open file; any other
        // failure (permission, I/O) is an incomplete reading, which refuses (B7).
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue;
        return null;
      }
      let sqlite = false;
      if (info.isFile()) {
        const mark = readSqliteMark(() => sqliteHeader(join(dir, fd)));
        if (mark === "gone") continue;
        if (mark === null) return null;
        sqlite = mark;
      }
      files.push({ path, dev: Number(info.dev), ino: Number(info.ino), sqlite });
    }
    if (!before || procStart(pid) !== before) return null;
    return files;
  } catch {
    // no-cause: an unreadable or vanished process is refused by the caller with its own reason.
    return null;
  }
}

// `lsof -F Din` records: f<fd>, D<device in hex>, i<inode>, n<name>. Only complete records count.
export function parseLsofRecords(output: string): OpenFile[] {
  const files: OpenFile[] = [];
  let dev: number | null = null;
  let ino: number | null = null;
  for (const line of output.split("\n")) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "f") {
      dev = null;
      ino = null;
    } else if (tag === "D") dev = Number.parseInt(value, 16);
    else if (tag === "i") ino = Number(value);
    else if (tag === "n" && dev !== null && ino !== null && Number.isSafeInteger(dev) && Number.isSafeInteger(ino)) {
      files.push({ path: value, dev, ino });
    }
  }
  return files;
}

export function lsofOpenFiles(pid: number, run = spawnSync): OpenFile[] | null {
  const result = run("lsof", ["-nP", "-w", "-p", String(pid), "-F", "Din"], {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0 || typeof result.stdout !== "string") return null;
  return parseLsofRecords(result.stdout);
}

// macOS has no kernel view of another process environment that this code trusts yet:
// the environment reader refuses there, so the first hop refuses with a clear message.
export const hostLegacyProbe = (platform = process.platform): LegacyProbe => ({
  environ: platform === "linux" ? procEnviron : () => null,
  openFiles: platform === "linux" ? procOpenFiles : platform === "darwin" ? (pid) => lsofOpenFiles(pid) : () => null,
  start: platform === "linux" ? procStartTime : () => null,
});

// Every database file the process holds must be one of the expected stores (by device and
// inode, so renames and links cannot hide it); the daemon must hold its main database.
export function legacyOpenStores(expected: readonly string[], open: OpenFile[] | null, main: string | null) {
  check(open, "legacy process open files unreadable");
  const known = new Map<string, string>();
  for (const path of expected) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const info = lstatSync(path + suffix, { throwIfNoEntry: false });
      if (info?.isFile()) known.set(info.dev + ":" + info.ino, path + suffix);
    }
  }
  const expectedPaths = new Set(expected.flatMap((path) => ["", "-wal", "-shm", "-journal"].map((s) => path + s)));
  const name = (file: OpenFile) => file.path.replace(/ \(deleted\)$/, "");
  // A database is recognized by its content (SQLite header) or its name, never by the name alone (B7).
  const held = open.filter(
    (file) => file.sqlite === true || DATABASE_FILE.test(name(file)) || known.has(file.dev + ":" + file.ino),
  );
  for (const file of held) {
    check(known.has(file.dev + ":" + file.ino), "legacy process holds a database outside its stores: " + file.path);
  }
  // Every descriptor named as an expected store (any suffix, with or without an extension) must be that
  // very file: a replaced inode under the expected name is refused.
  for (const file of open) {
    if (expectedPaths.has(name(file)))
      check(known.get(file.dev + ":" + file.ino) === name(file), "legacy process holds a replaced store: " + file.path);
  }
  if (main)
    check(
      held.some((file) => known.get(file.dev + ":" + file.ino) === main),
      "legacy daemon does not hold its main database",
    );
  return held.length;
}

export function legacyStoreBinding(state: string, receipt: RuntimeBootReceipt, probe: LegacyProbe = hostLegacyProbe()) {
  const file = join(state, ".env");
  check(resolve(receipt.envFile) === file, "legacy boot used another env file");
  const now = lstatSync(file, { throwIfNoEntry: false });
  check(
    receipt.env === null
      ? !now
      : Boolean(
          now?.isFile() &&
            now.ino === receipt.env.ino &&
            now.size === receipt.env.size &&
            now.mtimeMs === receipt.env.mtimeMs,
        ),
    "env file changed since the legacy boot",
  );
  const startBefore = probe.start ? probe.start(receipt.pid) : undefined;
  const live = probe.environ(receipt.pid);
  const home = live?.HOME;
  check(
    live && home,
    process.platform === "darwin"
      ? "migração do Ravi legado no macOS ainda não é verificável (o ambiente do processo não pode ser lido); nada foi parado"
      : "legacy process environment unreadable",
  );
  applyRaviEnvFile(live, file, true);
  check(
    resolve(live.RAVI_STATE_DIR || join(home, ".ravi")) === resolve(state),
    "legacy process uses another state directory",
  );
  const stores = effectiveStores(state, live);
  legacyOpenStores(stores, probe.openFiles(receipt.pid), receipt.name === "ravi" ? stores[0] : null);
  // Both samples (environment and descriptors) from ONE life of the process (B7).
  if (probe.start)
    check(startBefore && probe.start(receipt.pid) === startBefore, "legacy process restarted during the proof");
  return storeHash(stores);
}
