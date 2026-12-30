import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeBootReceipt } from "../runtime-process-identity.js";
import {
  heldFileMark,
  isKernelFilesystem,
  legacyOpenStores,
  linuxDevice,
  legacyStoreBinding,
  lsofOpenFiles,
  parseLsofRecords,
  procEnviron,
  mountFilesystems,
  procOpenFiles,
  type OpenFile,
} from "./legacy-proof.js";
import { effectiveStores, storeHash } from "./stores.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(envText: string | null, name = "ravi") {
  const home = mkdtempSync(join(tmpdir(), "ravi-legacy-proof-"));
  dirs.push(home);
  const state = join(home, ".ravi");
  mkdirSync(state, { mode: 0o700 });
  const envFile = join(state, ".env");
  if (envText !== null) writeFileSync(envFile, envText);
  const stat = envText === null ? null : lstatSync(envFile);
  const receipt = {
    schemaVersion: 1,
    name,
    pid: 4242,
    startedAt: 1,
    capturedAt: 2,
    runningVersion: "3.261213.13",
    bundlePath: "/x/node_modules/ravi.bot/dist/bundle/index.js",
    bundle: null,
    envFile,
    env: stat && { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino },
  } as unknown as RuntimeBootReceipt;
  return { home, state, envFile, receipt };
}

function held(...paths: string[]): OpenFile[] {
  return paths.map((path) => {
    const info = lstatSync(path);
    return { path, dev: info.dev, ino: info.ino };
  });
}

function database(path: string) {
  writeFileSync(path, "SQLite format 3\0");
  return path;
}

describe("legacyStoreBinding: open databases are primary, environment is secondary", () => {
  test("binds when the daemon holds its stores and the environment agrees", () => {
    const { home, state, receipt } = fixture("NATS_URL=nats://127.0.0.1:14222\n");
    const stores = effectiveStores(state, { HOME: home });
    database(stores[0]);
    database(stores[1]);
    const hash = legacyStoreBinding(state, receipt, {
      environ: () => ({ HOME: home }),
      openFiles: () => held(stores[0], stores[1]),
    });
    expect(hash).toBe(storeHash(stores));
  });

  test("refuses when the daemon holds a database outside the stores of its environment", () => {
    const { home, state, receipt } = fixture("");
    const stores = effectiveStores(state, { HOME: home });
    database(stores[0]);
    const stray = database(join(home, "elsewhere.db"));
    expect(() =>
      legacyStoreBinding(state, receipt, { environ: () => ({ HOME: home }), openFiles: () => held(stores[0], stray) }),
    ).toThrow("outside its stores");
  });

  test("refuses when the environment points the credentials elsewhere than the open files", () => {
    const { home, state, receipt } = fixture("");
    const stores = effectiveStores(state, { HOME: home });
    database(stores[0]);
    const credentials = stores.find((p) => p.endsWith("credentials.db"))!;
    database(credentials);
    expect(() =>
      legacyStoreBinding(state, receipt, {
        environ: () => ({ HOME: home, RAVI_CREDENTIALS_DB_PATH: join(home, "other-credentials.db") }),
        openFiles: () => held(stores[0], credentials),
      }),
    ).toThrow("outside its stores");
  });

  test("refuses a daemon that does not hold its main database", () => {
    const { home, state, receipt } = fixture("");
    const stores = effectiveStores(state, { HOME: home });
    database(stores[1]);
    expect(() =>
      legacyStoreBinding(state, receipt, { environ: () => ({ HOME: home }), openFiles: () => held(stores[1]) }),
    ).toThrow("main database");
  });

  test("a runner may hold no database at all", () => {
    const { home, state, receipt } = fixture("", "ravi-channels");
    const stores = effectiveStores(state, { HOME: home });
    expect(legacyStoreBinding(state, receipt, { environ: () => ({ HOME: home }), openFiles: () => [] })).toBe(
      storeHash(stores),
    );
  });

  test("refuses when the open files cannot be read", () => {
    const { home, state, receipt } = fixture("");
    expect(() =>
      legacyStoreBinding(state, receipt, { environ: () => ({ HOME: home }), openFiles: () => null }),
    ).toThrow("open files unreadable");
  });

  test("refuses when .env changed after the legacy boot", () => {
    const { home, state, envFile, receipt } = fixture("A=1\n");
    writeFileSync(envFile, "A=1\nRAVI_CREDENTIALS_DB_PATH=/elsewhere/c.db\n");
    expect(() => legacyStoreBinding(state, receipt, { environ: () => ({ HOME: home }), openFiles: () => [] })).toThrow(
      "env file changed",
    );
  });

  test("refuses when a .env appeared although the boot saw none", () => {
    const { home, state, envFile, receipt } = fixture(null);
    writeFileSync(envFile, "A=1\n");
    expect(() => legacyStoreBinding(state, receipt, { environ: () => ({ HOME: home }), openFiles: () => [] })).toThrow(
      "env file changed",
    );
  });

  test("refuses when the live environment cannot be read", () => {
    const { state, receipt } = fixture("");
    expect(() => legacyStoreBinding(state, receipt, { environ: () => null, openFiles: () => [] })).toThrow(
      process.platform === "darwin" ? "macOS" : "environment unreadable",
    );
  });

  test("refuses when the live process runs on another state directory", () => {
    const { home, state, receipt } = fixture("");
    expect(() =>
      legacyStoreBinding(state, receipt, {
        environ: () => ({ HOME: home, RAVI_STATE_DIR: join(home, "other") }),
        openFiles: () => [],
      }),
    ).toThrow("another state directory");
  });

  test("refuses a receipt that names another env file", () => {
    const { home, state, receipt } = fixture("");
    const moved = { ...receipt, envFile: join(home, "elsewhere.env") } as RuntimeBootReceipt;
    expect(() => legacyStoreBinding(state, moved, { environ: () => ({ HOME: home }), openFiles: () => [] })).toThrow(
      "another env file",
    );
  });

  test("a WAL of the main database counts as one of the stores", () => {
    const { home, state } = fixture("");
    const stores = effectiveStores(state, { HOME: home });
    database(stores[0]);
    writeFileSync(stores[0] + "-wal", "");
    expect(legacyOpenStores(stores, held(stores[0], stores[0] + "-wal"), stores[0])).toBe(2);
  });
});

describe("open file readers", () => {
  // Captured from `lsof -nP -w -p <pid> -F Din` on macOS 15 (paths shortened).
  const LSOF = [
    "p91234",
    "fcwd",
    "D0x1000011",
    "i2",
    "n/",
    "ftxt",
    "D0x1000011",
    "i1234567",
    "n/opt/homebrew/bin/bun",
    "f19",
    "D0x1000011",
    "i8800001",
    "n/Users/u/.ravi/ravi.db",
    "f20",
    "D0x1000011",
    "i8800002",
    "n/Users/u/.ravi/ravi.db-wal",
    "f21",
    "n/dev/null",
    "",
  ].join("\n");

  test("parses lsof records and drops incomplete ones", () => {
    expect(parseLsofRecords(LSOF)).toEqual([
      { path: "/", dev: 0x1000011, ino: 2 },
      { path: "/opt/homebrew/bin/bun", dev: 0x1000011, ino: 1234567 },
      { path: "/Users/u/.ravi/ravi.db", dev: 0x1000011, ino: 8800001 },
      { path: "/Users/u/.ravi/ravi.db-wal", dev: 0x1000011, ino: 8800002 },
    ]);
  });

  test("lsof failure is unreadable, never an empty list", () => {
    const run = (() => ({ status: 1, stdout: "" })) as unknown as typeof import("node:child_process").spawnSync;
    expect(lsofOpenFiles(4242, run)).toBeNull();
  });

  test.skipIf(process.platform !== "linux")("reads this process environment and open files from the kernel", () => {
    // The kernel's view is the environment the process STARTED with (a preload may change process.env later).
    const started = readFileSync("/proc/self/environ", "utf8")
      .split("\0")
      .find((e) => e.startsWith("HOME="))
      ?.slice(5);
    expect(procEnviron(process.pid)?.HOME).toBe(started);
    const { home } = fixture("");
    const path = database(join(home, "probe.db"));
    const fd = openSync(path, "r");
    try {
      const info = lstatSync(path);
      expect(procOpenFiles(process.pid)?.some((f) => f.dev === info.dev && f.ino === info.ino)).toBe(true);
    } finally {
      closeSync(fd);
    }
  });

  test("a process that does not exist is unreadable", () => {
    expect(procEnviron(2 ** 22 + 12345)).toBeNull();
    expect(procOpenFiles(2 ** 22 + 12345)).toBeNull();
  });
});

describe("B7: databases by content, stores by identity, one process life", () => {
  test("a SQLite file outside the stores is refused even without a .db name", () => {
    const { home, state } = fixture("");
    const stores = effectiveStores(state, { HOME: home });
    database(stores[0]);
    for (const name of ["outra.sqlite", "credentials"]) {
      const stray = database(join(home, name));
      const files = [...held(stores[0]), { ...held(stray)[0], sqlite: true }];
      expect(() => legacyOpenStores(stores, files, stores[0])).toThrow("holds a database outside its stores");
    }
    // A non-SQLite regular file with an unremarkable name is not a database.
    const log = join(home, "daemon.log");
    writeFileSync(log, "text");
    expect(legacyOpenStores(stores, [...held(stores[0]), { ...held(log)[0], sqlite: false }], stores[0])).toBe(1);
  });

  test("a descriptor under an expected store name but another inode (replaced file) is refused", () => {
    const { home, state } = fixture("");
    const stores = effectiveStores(state, { HOME: home });
    database(stores[0]);
    const other = database(join(home, "copy.db"));
    const replaced = { path: stores[0], dev: lstatSync(other).dev, ino: lstatSync(other).ino };
    expect(() => legacyOpenStores(stores, [replaced], null)).toThrow();
  });

  test("the environment and the descriptors must come from the same life of the PID", () => {
    const { home, state, receipt } = fixture("");
    const stores = effectiveStores(state, { HOME: home });
    database(stores[0]);
    let starts = 0;
    expect(() =>
      legacyStoreBinding(state, receipt, {
        environ: () => ({ HOME: home }),
        openFiles: () => held(stores[0]),
        start: () => String(++starts),
      }),
    ).toThrow("restarted during the proof");
    expect(
      legacyStoreBinding(state, receipt, {
        environ: () => ({ HOME: home }),
        openFiles: () => held(stores[0]),
        start: () => "7",
      }),
    ).toBe(storeHash(stores));
  });

  test.skipIf(process.platform !== "linux")("the kernel reader recognizes a SQLite file by its header", () => {
    const { home } = fixture("");
    const path = database(join(home, "no-extension"));
    const fd = openSync(path, "r");
    try {
      const info = lstatSync(path);
      expect(procOpenFiles(process.pid)?.find((f) => f.dev === info.dev && f.ino === info.ino)?.sqlite).toBe(true);
    } finally {
      closeSync(fd);
    }
  });
});

describe("files on kernel filesystems are never read for a header", () => {
  // Shape of /proc/<pid>/mountinfo on an Ubuntu host with debugfs and tracefs mounted.
  const MOUNTINFO = [
    "22 28 0:21 / /sys rw,nosuid,nodev,noexec,relatime shared:7 - sysfs sysfs rw",
    "23 28 0:22 / /proc rw,nosuid,nodev,noexec,relatime shared:13 - proc proc rw",
    "28 1 252:1 / / rw,relatime shared:1 - ext4 /dev/vda1 rw",
    "33 22 0:7 / /sys/kernel/debug rw,nosuid,nodev,noexec,relatime shared:15 - debugfs debugfs rw",
    "34 22 0:12 / /sys/kernel/tracing rw,nosuid,nodev,noexec,relatime shared:16 - tracefs tracefs rw",
    "35 33 0:12 / /sys/kernel/debug/tracing rw,nosuid,nodev,noexec,relatime shared:17 - tracefs tracefs rw",
    "40 29 0:26 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw",
    "41 28 259:65538 / /srv rw,relatime - xfs /dev/nvme0n1p2 rw",
    "malformed line",
    "",
  ].join("\n");

  test("maps each mount device to its filesystem type, with large majors and minors", () => {
    const types = mountFilesystems(MOUNTINFO);
    expect(types.get(linuxDevice(0, 12))).toBe("tracefs");
    expect(types.get(linuxDevice(0, 7))).toBe("debugfs");
    expect(types.get(linuxDevice(0, 22))).toBe("proc");
    expect(types.get(linuxDevice(252, 1))).toBe("ext4");
    expect(types.get(linuxDevice(0, 26))).toBe("tmpfs");
    expect(types.get(linuxDevice(259, 65538))).toBe("xfs");
    expect(types.size).toBe(8 - 1); // two tracefs mounts share one device
  });

  test("linuxDevice matches what stat reports (glibc makedev)", () => {
    expect(linuxDevice(0, 12)).toBe(12);
    expect(linuxDevice(252, 1)).toBe(252 * 256 + 1);
    // minor 65538 = 0x10002: low byte 0x02, high part 0x100 shifted 12 more; major 259 shifted 8.
    expect(linuxDevice(259, 65538)).toBe(0x10010302);
  });

  test("kernel interfaces are skipped; storage, tmpfs and unknown devices are read", () => {
    for (const type of ["tracefs", "debugfs", "sysfs", "proc", "securityfs", "cgroup2"])
      expect(isKernelFilesystem(type)).toBe(true);
    // devtmpfs (/dev) can hold a regular file, so a database there is read and judged (review B1).
    for (const type of ["ext4", "xfs", "btrfs", "zfs", "tmpfs", "devtmpfs", "overlay", "nfs4", undefined])
      expect(isKernelFilesystem(type)).toBe(false);
  });

  test("a held trace marker passes the proof; a stray database next to it still refuses", () => {
    const { home, state } = fixture("");
    const stores = effectiveStores(state, { HOME: home });
    database(stores[0]);
    const marker: OpenFile = { path: "/sys/kernel/debug/tracing/trace_marker", dev: 12, ino: 7, sqlite: false };
    expect(legacyOpenStores(stores, [...held(stores[0]), marker], stores[0])).toBe(1);
    const stray = database(join(home, "outra.db"));
    expect(() =>
      legacyOpenStores(stores, [...held(stores[0]), marker, { ...held(stray)[0], sqlite: false }], stores[0]),
    ).toThrow("holds a database outside its stores");
  });

  test.skipIf(process.platform !== "linux")(
    "a held /proc file whose read fails does not make the reading incomplete",
    () => {
      const fd = openSync("/proc/self/mem", "r");
      try {
        const files = procOpenFiles(process.pid);
        expect(files).not.toBeNull();
        expect(files?.some((f) => f.path === "/proc/" + process.pid + "/mem" || f.path.endsWith("/mem"))).toBe(true);
      } finally {
        closeSync(fd);
      }
    },
  );
});

describe("heldFileMark: what is read, and what a failed read means", () => {
  const failing = (code: string) => () => {
    throw Object.assign(new Error(code), { code });
  };

  test("a file on a kernel filesystem is never read, whatever the read would do (EACCES, EINVAL)", () => {
    for (const code of ["EACCES", "EINVAL", "EIO", "EPERM"]) {
      expect(heldFileMark(true, "sysfs", failing(code))).toBe(false);
      expect(heldFileMark(true, "tracefs", failing(code))).toBe(false);
    }
    // Not a regular file (socket, pipe, character device): never read either.
    expect(heldFileMark(false, "ext4", failing("EACCES"))).toBe(false);
  });

  test("a regular file on storage is read; its failure refuses, a closed descriptor is gone", () => {
    expect(heldFileMark(true, "ext4", () => true)).toBe(true);
    expect(heldFileMark(true, "tmpfs", () => false)).toBe(false);
    expect(heldFileMark(true, "devtmpfs", () => true)).toBe(true);
    expect(heldFileMark(true, undefined, () => true)).toBe(true);
    for (const code of ["EACCES", "EINVAL", "EIO"]) expect(heldFileMark(true, "ext4", failing(code))).toBeNull();
    expect(heldFileMark(true, "ext4", failing("ENOENT"))).toBe("gone");
  });
});

describe("the mount table is part of the reading", () => {
  test.skipIf(process.platform !== "linux")(
    "an unreadable mountinfo refuses (null), never an unknown filesystem",
    () => {
      const failing = () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      };
      expect(procOpenFiles(process.pid, failing)).toBeNull();
      expect(procOpenFiles(process.pid)).not.toBeNull();
    },
  );
});
