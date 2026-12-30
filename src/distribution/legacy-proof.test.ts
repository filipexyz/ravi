import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeBootReceipt } from "../runtime-process-identity.js";
import {
  legacyOpenStores,
  legacyStoreBinding,
  lsofOpenFiles,
  parseLsofRecords,
  procEnviron,
  procOpenFiles,
  readSqliteMark,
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

describe("descriptors the kernel refuses to read (tracefs and debugfs)", () => {
  const failing = (code: string) => () => {
    throw Object.assign(new Error(code), { code });
  };

  test("EINVAL is not a database; ENOENT is a closed descriptor; any other error refuses", () => {
    expect(readSqliteMark(failing("EINVAL"))).toBe(false);
    expect(readSqliteMark(failing("ENOENT"))).toBe("gone");
    for (const code of ["EIO", "EACCES", "EPERM", "EISDIR"]) expect(readSqliteMark(failing(code))).toBeNull();
    expect(readSqliteMark(() => true)).toBe(true);
    expect(readSqliteMark(() => false)).toBe(false);
  });

  test("a root Bun daemon holding trace_marker passes the proof; a stray database it holds still refuses", () => {
    const { home, state } = fixture("");
    const stores = effectiveStores(state, { HOME: home });
    database(stores[0]);
    // What procOpenFiles records for fd 5 of a Bun process running as root on a host with tracefs mounted.
    const marker: OpenFile = { path: "/sys/kernel/debug/tracing/trace_marker", dev: 9_999_001, ino: 7, sqlite: false };
    expect(legacyOpenStores(stores, [...held(stores[0]), marker], stores[0])).toBe(1);
    // The same mark does not hide a database by name: a .db outside the stores is still refused.
    const stray = database(join(home, "outra.db"));
    const named: OpenFile = { ...held(stray)[0], sqlite: false };
    expect(() => legacyOpenStores(stores, [...held(stores[0]), marker, named], stores[0])).toThrow(
      "holds a database outside its stores",
    );
  });
});
