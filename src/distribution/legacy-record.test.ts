import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createUpdateSnapshotId,
  SNAPSHOT_ID_PATTERN,
  storesChangedSinceSnapshot,
  updateSnapshotAside,
  type UpdateSnapshotManifest,
} from "../update-snapshot.js";
import { bootTestCut, labCutsEnabled, LAB_CUTS_MARKER, updateTestCut, UpdateTestCutError } from "../update-test-cut.js";
import { currentId, legacyId, ReleaseStore, type LegacyRecord } from "./releases.js";
import { checkSavedProcesses } from "./saved-processes.js";
import { approvalMatches, approvalToken, legacyReturned } from "./journal.js";
import { packTree } from "../../scripts/pack-github-release.js";
import { guardedPm2Delete, pm2NodeArgsDigest, type Pm2Process } from "../pm2.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home() {
  const root = mkdtempSync(join(tmpdir(), "ravi-legacy-record-"));
  dirs.push(root);
  const state = join(root, ".ravi");
  mkdirSync(state, { mode: 0o700 });
  const pkg = join(root, "global/node_modules/ravi.bot");
  mkdirSync(join(pkg, "dist/bundle"), { recursive: true });
  const bundle = Buffer.from("legacy bundle 3.261213.13");
  writeFileSync(join(pkg, "dist/bundle/index.js"), bundle);
  const record: LegacyRecord = {
    kind: "ravi.legacy-global.v1",
    version: "3.261213.13",
    root: pkg,
    bundleSha256: createHash("sha256").update(bundle).digest("hex"),
    bundleBytes: bundle.length,
  };
  // An empty catalog: the legacy predecessor is never in it.
  const store = new ReleaseStore(state, { repository: "filipexyz/ravi", heads: {}, releases: [] });
  return { root, state, pkg, record, store };
}

describe("legacy predecessor record (A outside the catalog)", () => {
  test("a remembered legacy install resolves as the predecessor without any catalog entry", () => {
    const { pkg, record, store } = home();
    const id = store.rememberLegacy(record);
    expect(id).toBe(legacyId(record));
    expect(store.rememberLegacy(record)).toBe(id);
    const local = store.local(id);
    expect(local.cwd).toBe(pkg);
    expect(local.version).toBe("3.261213.13");
    expect(local.manifest.files[0].sha256).toBe(record.bundleSha256);
    expect(() => store.reauthorize(id)).not.toThrow();
    expect(() => store.reauthorize(id, true)).toThrow("authorization revoked");
  });

  test("an unknown id is still untrusted, and a changed legacy bundle is refused", () => {
    const { pkg, record, store } = home();
    expect(() => store.pin("0".repeat(64))).toThrow("not trusted");
    const id = store.rememberLegacy(record);
    writeFileSync(join(pkg, "dist/bundle/index.js"), "tampered");
    expect(() => store.local(id)).toThrow("legacy installation changed");
  });

  test("a legacy record can only be returned to: activation removes the managed pointer", () => {
    const { state, record, store } = home();
    const id = store.rememberLegacy(record);
    expect(() => store.activate(id, null, () => true)).toThrow("cannot be activated");
    const fake = "a".repeat(64);
    mkdirSync(join(state, "distribution/releases", fake, "package"), { recursive: true });
    symlinkSync(`releases/${fake}/package`, join(state, "distribution/current"));
    expect(currentId(state)).toBe(fake);
    store.activate(id, fake, () => true, true);
    expect(lstatSync(join(state, "distribution/current"), { throwIfNoEntry: false })).toBeUndefined();
  });

  test("a tampered record file does not resolve", () => {
    const { state, record, store } = home();
    const id = store.rememberLegacy(record);
    writeFileSync(join(state, "distribution/legacy", id + ".json"), JSON.stringify({ ...record, version: "9.9.9" }));
    expect(() => store.legacy(id)).toThrow("invalid legacy record");
  });
});

describe("stores written since the snapshot", () => {
  function manifest(state: string, files: Array<{ source: string; content: string }>): UpdateSnapshotManifest {
    return {
      protocol: 1 as never,
      id: "20261221T000000Z-abcdef",
      createdAt: "2026-12-21T00:00:00.000Z",
      previousRelease: "3.261213.13",
      targetRelease: "3.261221.900",
      method: "copy",
      stores: [join(state, "ravi.db"), join(state, "chat.db")],
      files: files.map((file, index) => ({
        source: file.source,
        name: `${index}-x`,
        bytes: Buffer.byteLength(file.content),
        sha256: createHash("sha256").update(file.content).digest("hex"),
      })),
    };
  }

  test("identical stores need no restore; any written, appeared or vanished file is reported", () => {
    const { state } = home();
    writeFileSync(join(state, "ravi.db"), "main");
    writeFileSync(join(state, "ravi.db-wal"), "wal");
    const m = manifest(state, [
      { source: join(state, "ravi.db"), content: "main" },
      { source: join(state, "ravi.db-wal"), content: "wal" },
    ]);
    expect(storesChangedSinceSnapshot(m)).toBeNull();
    writeFileSync(join(state, "ravi.db-wal"), "wal+");
    expect(storesChangedSinceSnapshot(m)).toContain("ravi.db-wal changed");
    writeFileSync(join(state, "ravi.db-wal"), "wal");
    writeFileSync(join(state, "chat.db"), "new");
    expect(storesChangedSinceSnapshot(m)).toContain("chat.db appeared");
    rmSync(join(state, "chat.db"));
    rmSync(join(state, "ravi.db-wal"));
    expect(storesChangedSinceSnapshot(m)).toContain("ravi.db-wal vanished");
  });

  test("N19: same size and same mtime still differ by content; a hot journal is a change; SHM is not", () => {
    const { state } = home();
    writeFileSync(join(state, "ravi.db"), "main");
    writeFileSync(join(state, "ravi.db-wal"), "wal");
    const m = manifest(state, [
      { source: join(state, "ravi.db"), content: "main" },
      { source: join(state, "ravi.db-wal"), content: "wal" },
    ]);
    const { mtime } = lstatSync(join(state, "ravi.db-wal"));
    writeFileSync(join(state, "ravi.db-wal"), "WAL");
    utimesSync(join(state, "ravi.db-wal"), mtime, mtime);
    expect(storesChangedSinceSnapshot(m)).toContain("ravi.db-wal changed");
    writeFileSync(join(state, "ravi.db-wal"), "wal");
    writeFileSync(join(state, "ravi.db-shm"), "shared memory only");
    expect(storesChangedSinceSnapshot(m)).toBeNull();
    writeFileSync(join(state, "ravi.db-journal"), "hot");
    expect(storesChangedSinceSnapshot(m)).toContain("ravi.db-journal appeared");
  });

  test("N19: a symlinked or hard-linked sidecar is refused before anything is copied", async () => {
    const { listStoreFiles } = await import("../update-snapshot.js");
    const { root, state } = home();
    writeFileSync(join(state, "ravi.db"), "main");
    writeFileSync(join(root, "elsewhere"), "x");
    symlinkSync(join(root, "elsewhere"), join(state, "ravi.db-wal"));
    expect(() => listStoreFiles([join(state, "ravi.db")])).toThrow("Unsafe store file");
    rmSync(join(state, "ravi.db-wal"));
    linkSync(join(root, "elsewhere"), join(state, "ravi.db-shm"));
    expect(() => listStoreFiles([join(state, "ravi.db")])).toThrow("Unsafe store file");
    rmSync(join(state, "ravi.db-shm"));
    expect(listStoreFiles([join(state, "ravi.db")]).length).toBe(1);
  });
});

describe("injected update cuts", () => {
  const noKill = () => {};
  test("fire once at the named point, only when the operator placed the file", () => {
    const { state } = home();
    expect(() => updateTestCut(state, "after-snapshot", noKill, true)).not.toThrow();
    mkdirSync(join(state, "updates"));
    writeFileSync(join(state, "updates/test-cut.json"), JSON.stringify({ point: "after-snapshot", mode: "fail" }));
    expect(() => updateTestCut(state, "before-stop-a", noKill, true)).not.toThrow();
    expect(() => updateTestCut(state, "after-snapshot", noKill, true)).toThrow(UpdateTestCutError);
    expect(existsSync(join(state, "updates/test-cut.json"))).toBe(false);
    expect(() => updateTestCut(state, "after-snapshot", noKill, true)).not.toThrow();
  });

  test("a production artifact ignores a valid test-cut.json; a lab artifact honors it", () => {
    const { root, state } = home();
    const bundle = join(root, "pkg/dist/bundle");
    mkdirSync(bundle, { recursive: true });
    mkdirSync(join(state, "updates"));
    const arm = (point: string) =>
      writeFileSync(join(state, "updates/test-cut.json"), JSON.stringify({ point, mode: "fail" }));
    // Production: no marker next to the bundle.
    expect(labCutsEnabled(bundle)).toBe(false);
    arm("after-snapshot");
    expect(() => updateTestCut(state, "after-snapshot", noKill, labCutsEnabled(bundle))).not.toThrow();
    expect(existsSync(join(state, "updates/test-cut.json"))).toBe(true);
    arm("b-boot");
    const codes: number[] = [];
    bootTestCut(state, (code) => codes.push(code), labCutsEnabled(bundle));
    expect(codes).toEqual([]);
    // The source tree (what tests and an unbuilt CLI run) is not a lab build either.
    expect(labCutsEnabled()).toBe(false);
    // Lab: the marker the lab build writes.
    writeFileSync(join(bundle, LAB_CUTS_MARKER), "");
    expect(labCutsEnabled(bundle)).toBe(true);
    bootTestCut(state, (code) => codes.push(code), labCutsEnabled(bundle));
    expect(codes).toEqual([1]);
    arm("after-snapshot");
    expect(() => updateTestCut(state, "after-snapshot", noKill, labCutsEnabled(bundle))).toThrow(UpdateTestCutError);
  });

  test("only the lab pack accepts a tree with the lab cut marker", () => {
    const { root } = home();
    const tree = join(root, "tree");
    mkdirSync(join(tree, "dist/bundle"), { recursive: true });
    const out = join(root, "out");
    mkdirSync(out);
    const target = {
      version: "3.261221.902",
      channel: "next" as const,
      commit: "b".repeat(40),
      platform: "linux-x64-gnu" as const,
    };
    writeFileSync(join(tree, "dist/bundle", LAB_CUTS_MARKER), "");
    expect(() => packTree(tree, out, target)).toThrow("production package carries the lab cut marker");
    rmSync(join(tree, "dist/bundle", LAB_CUTS_MARKER));
    expect(() => packTree(tree, out, target, true)).toThrow("lab package needs dist/bundle/lab-cuts");
  });

  test("B20: a test-cut.json whose metadata cannot be read (EACCES) is no cut, with one log line", () => {
    const { state } = home();
    mkdirSync(join(state, "updates"));
    writeFileSync(join(state, "updates/test-cut.json"), JSON.stringify({ point: "b-boot" }));
    chmodSync(join(state, "updates"), 0o000);
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const codes: number[] = [];
      expect(() => bootTestCut(state, (code) => codes.push(code), true)).not.toThrow();
      expect(() => updateTestCut(state, "after-snapshot", () => {}, true)).not.toThrow();
      expect(codes).toEqual([]);
      expect(logged.mock.calls.some((call) => String(call[0]).includes("test-cut.json cannot be read"))).toBe(true);
    } finally {
      logged.mockRestore();
      chmodSync(join(state, "updates"), 0o700);
    }
  });

  test("an unreadable test-cut.json is no cut, even in a lab build", () => {
    const { state } = home();
    mkdirSync(join(state, "updates"));
    writeFileSync(join(state, "updates/test-cut.json"), "{");
    const codes: number[] = [];
    expect(() => bootTestCut(state, (code) => codes.push(code), true)).not.toThrow();
    expect(() => updateTestCut(state, "after-snapshot", noKill, true)).not.toThrow();
    expect(codes).toEqual([]);
    writeFileSync(join(state, "updates/test-cut.json"), "[]");
    expect(() => updateTestCut(state, "after-snapshot", noKill, true)).not.toThrow();
  });

  test("b-boot refuses every boot while the file is there, and only that point does", () => {
    const { state } = home();
    mkdirSync(join(state, "updates"));
    const codes: number[] = [];
    bootTestCut(state, (code) => codes.push(code), true);
    expect(codes).toEqual([]);
    writeFileSync(join(state, "updates/test-cut.json"), JSON.stringify({ point: "b-boot", mode: "fail" }));
    bootTestCut(state, (code) => codes.push(code), true);
    bootTestCut(state, (code) => codes.push(code), true);
    expect(codes).toEqual([1, 1]);
    expect(existsSync(join(state, "updates/test-cut.json"))).toBe(true);
    writeFileSync(join(state, "updates/test-cut.json"), JSON.stringify({ point: "after-start-b", mode: "fail" }));
    bootTestCut(state, (code) => codes.push(code), true);
    expect(codes).toEqual([1, 1]);
  });

  test("kill mode ends the process instead of throwing", () => {
    const { state } = home();
    mkdirSync(join(state, "updates"));
    writeFileSync(join(state, "updates/test-cut.json"), JSON.stringify({ point: "after-start-b", mode: "kill" }));
    let killed = false;
    expect(() =>
      updateTestCut(
        state,
        "after-start-b",
        () => {
          killed = true;
        },
        true,
      ),
    ).toThrow(UpdateTestCutError);
    expect(killed).toBe(true);
  });
});

describe("saved PM2 list on the return to a legacy install", () => {
  function legacyList(state: string, pkg: string) {
    const bundle = join(pkg, "dist/bundle/index.js");
    const live: Pm2Process[] = [
      {
        name: "ravi",
        pm_id: 1,
        pid: 11,
        status: "online",
        cpu: 0,
        memory: 0,
        execPath: bundle,
        interpreter: "/bin/sh",
        cwd: pkg,
        args: ["daemon", "run"],
      },
      {
        name: "ravi-channels",
        pm_id: 2,
        pid: 12,
        status: "online",
        cpu: 0,
        memory: 0,
        execPath: "/opt/bun/bin/bun",
        interpreter: "/bin/sh",
        cwd: pkg,
        args: [bundle, "channels", "run"],
      },
    ];
    const saved = live.map((p) => ({
      name: p.name,
      pm_cwd: p.cwd,
      pm_exec_path: p.execPath,
      exec_interpreter: p.interpreter,
      args: p.args,
      RAVI_STATE_DIR: state,
    }));
    return { live, saved };
  }

  test("A's own registration is accepted only for the recorded root, and only as saved", () => {
    const { root, state, pkg } = home();
    const dump = join(root, "dump.pm2");
    const { live, saved } = legacyList(state, pkg);
    writeFileSync(dump, JSON.stringify([{ name: "ravi-nats" }, ...saved]));
    // Without the legacy root it is not a managed release: refused as before.
    expect(() => checkSavedProcesses(state, live, "/opt/bun/bin/bun", dump)).toThrow("PM2 did not persist");
    expect(() => checkSavedProcesses(state, live, "/opt/bun/bin/bun", dump, pkg)).not.toThrow();
    expect(() =>
      checkSavedProcesses(state, live, "/opt/bun/bin/bun", dump, join(root, "other/node_modules/ravi.bot")),
    ).toThrow("PM2 did not persist");
    writeFileSync(dump, JSON.stringify([saved[0], { ...saved[1], args: ["x.js", "channels", "run"] }]));
    expect(() => checkSavedProcesses(state, live, "/opt/bun/bin/bun", dump, pkg)).toThrow("PM2 did not persist");
    writeFileSync(dump, JSON.stringify([saved[0], { ...saved[1], RAVI_STATE_DIR: "/elsewhere" }]));
    expect(() => checkSavedProcesses(state, live, "/opt/bun/bin/bun", dump, pkg)).toThrow("PM2 did not persist");
    writeFileSync(dump, JSON.stringify([saved[0]]));
    expect(() => checkSavedProcesses(state, live, "/opt/bun/bin/bun", dump, pkg)).toThrow("PM2 did not persist");
  });

  test("B8: the broker and A's launch command are part of what must be saved", () => {
    const { root, state, pkg } = home();
    const dump = join(root, "dump.pm2");
    const { live, saved } = legacyList(state, pkg);
    const nats: Pm2Process = {
      name: "ravi-nats",
      pm_id: 0,
      pid: 9,
      status: "online",
      cpu: 0,
      memory: 0,
      execPath: "/s/bin/nats-server",
      interpreter: "none",
      cwd: root,
      args: ["-p", "14222"],
    };
    const natsSaved = {
      name: "ravi-nats",
      pm_exec_path: "/s/bin/nats-server",
      exec_interpreter: "none",
      args: ["-p", "14222"],
    };
    const withNode = live.map((p) => ({ ...p, nodeArgsDigest: pm2NodeArgsDigest(["-c", "exec bun"]) }));
    const savedNode = saved.map((item) => ({ ...item, node_args: ["-c", "exec bun"] }));
    writeFileSync(dump, JSON.stringify([natsSaved, ...savedNode]));
    expect(() => checkSavedProcesses(state, [nats, ...withNode], "/b", dump, pkg)).not.toThrow();
    // Broker missing from the saved list, or saved with another program or arguments.
    writeFileSync(dump, JSON.stringify(savedNode));
    expect(() => checkSavedProcesses(state, [nats, ...withNode], "/b", dump, pkg)).toThrow(
      "did not persist the broker",
    );
    writeFileSync(dump, JSON.stringify([{ ...natsSaved, args: ["-p", "4222"] }, ...savedNode]));
    expect(() => checkSavedProcesses(state, [nats, ...withNode], "/b", dump, pkg)).toThrow(
      "did not persist the broker",
    );
    writeFileSync(dump, JSON.stringify([{ ...natsSaved, autorestart: false }, ...savedNode]));
    expect(() => checkSavedProcesses(state, [nats, ...withNode], "/b", dump, pkg)).toThrow(
      "did not persist the broker",
    );
    // A saved with another shell in node_args, or without autorestart.
    writeFileSync(dump, JSON.stringify([natsSaved, { ...savedNode[0], node_args: ["-c", "exec evil"] }, savedNode[1]]));
    expect(() => checkSavedProcesses(state, [nats, ...withNode], "/b", dump, pkg)).toThrow(
      "did not persist the selected runtime",
    );
    writeFileSync(dump, JSON.stringify([natsSaved, { ...savedNode[0], autorestart: false }, savedNode[1]]));
    expect(() => checkSavedProcesses(state, [nats, ...withNode], "/b", dump, pkg)).toThrow(
      "did not persist the selected runtime",
    );
  });
});

describe("guarded pm2 delete <id>", () => {
  type Entry = { pm_id: number; name: string; namespace?: string };
  function host(entries: Entry[], removes: (list: Entry[]) => Entry[] = (list) => list.filter((e) => e.pm_id !== 0)) {
    let list = entries.slice();
    let calls = 0;
    return {
      list: () => list,
      remove: async () => {
        calls += 1;
        list = removes(list);
        return true;
      },
      calls: () => calls,
    };
  }
  test("removes only the judged registration", async () => {
    const h = host([
      { pm_id: 0, name: "ravi" },
      { pm_id: 1, name: "ravi-nats" },
    ]);
    expect(await guardedPm2Delete(0, "ravi", h.list, h.remove)).toEqual({ ok: true });
    expect(h.list().map((e) => e.name)).toEqual(["ravi-nats"]);
  });
  test("refuses before deleting when another process is NAMED or NAMESPACED as the id", async () => {
    for (const other of [
      { pm_id: 7, name: "0" },
      { pm_id: 7, name: "app", namespace: "0" },
    ]) {
      const h = host([{ pm_id: 0, name: "ravi" }, other]);
      expect(await guardedPm2Delete(0, "ravi", h.list, h.remove)).toEqual({ ok: false, reason: "changed" });
      expect(h.calls()).toBe(0);
    }
  });
  test("reports collateral and a delete that removed something else", async () => {
    const wide = host(
      [
        { pm_id: 0, name: "ravi" },
        { pm_id: 3, name: "client-app" },
      ],
      () => [],
    );
    expect(await guardedPm2Delete(0, "ravi", wide.list, wide.remove)).toEqual({
      ok: false,
      reason: "collateral",
      missing: ["client-app (id 3)"],
    });
    const wrong = host(
      [
        { pm_id: 0, name: "ravi" },
        { pm_id: 3, name: "client-app" },
      ],
      (l) => l.filter((e) => e.pm_id !== 3),
    );
    expect((await guardedPm2Delete(0, "ravi", wrong.list, wrong.remove)).ok).toBe(false);
  });
});

describe("first-hop snapshot id, out of the legacy updater's pruning", () => {
  // The pruning pattern of every legacy updater with snapshots (3.261205.16, 3.261211.20, 3.261213.13;
  // unchanged since it appeared in dada9711c8): an anchored id without suffix. 3.261113.3 has no snapshots.
  const LEGACY_PRUNE = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;
  test("a legacy-hop id ends in -legacy: ours, never the legacy updater's", () => {
    const now = new Date("2026-12-22T00:46:16.123Z");
    const hop = createUpdateSnapshotId(now, true);
    expect(hop).toMatch(/^20261222T004616Z-[0-9a-f]{6}-legacy$/);
    expect(SNAPSHOT_ID_PATTERN.test(hop)).toBe(true);
    expect(LEGACY_PRUNE.test(hop)).toBe(false);
    const plain = createUpdateSnapshotId(now);
    expect(SNAPSHOT_ID_PATTERN.test(plain)).toBe(true);
    expect(LEGACY_PRUNE.test(plain)).toBe(true);
    expect(SNAPSHOT_ID_PATTERN.test(plain + "-other")).toBe(false);
  });
  test("what B wrote goes to distribution/discarded on a legacy return, outside updates/", () => {
    const hop = { id: "20261222T004616Z-73b072-legacy" };
    expect(updateSnapshotAside("/s", hop)).toBe("/s/distribution/discarded/20261222T004616Z-73b072-legacy");
    expect(updateSnapshotAside("/s", hop, "/other")).toBe("/other/.ravi-discarded-20261222T004616Z-73b072-legacy");
    const plain = { id: "20261222T004616Z-73b072" };
    expect(updateSnapshotAside("/s", plain)).toBe("/s/updates/snapshots/20261222T004616Z-73b072/candidate");
    expect(updateSnapshotAside("/s", plain, "/other")).toBe("/other/.ravi-update-candidate-20261222T004616Z-73b072");
  });
});

describe("B11: room for the copy-back is checked per device, before anything is removed", () => {
  const mb = 1024 ** 2;
  const manifest = (files: Array<{ source: string; bytes: number }>, distribution = true) =>
    ({
      id: "20261222T000000Z-abcdef-legacy",
      ...(distribution ? { distribution: { from: "a".repeat(64), to: "b".repeat(64), active: null } } : {}),
      files: files.map((f, i) => ({ ...f, name: `${i}-x`, sha256: String(i) })),
    }) as unknown as UpdateSnapshotManifest;
  const none = () => false;

  test("a distribution restore copies even on the snapshot's own disk (no reflink): that copy counts", async () => {
    const { restoreSpaceShortfall } = await import("../update-snapshot.js");
    const m = manifest([{ source: "/s/ravi.db", bytes: 1024 * mb }]);
    const sameDisk = () => 1;
    expect(restoreSpaceShortfall("/s", m, sameDisk, () => 300 * mb, none)).toContain("/s has");
    expect(restoreSpaceShortfall("/s", m, sameDisk, () => 2048 * mb, none)).toBeNull();
    // Without a distribution binding a same-disk store comes back by rename.
    expect(
      restoreSpaceShortfall(
        "/s",
        manifest([{ source: "/s/ravi.db", bytes: 1024 * mb }], false),
        sameDisk,
        () => 0,
        none,
      ),
    ).toBeNull();
  });

  test("two folders on one other disk add up", async () => {
    const { restoreSpaceShortfall } = await import("../update-snapshot.js");
    const m = manifest([
      { source: "/other/a/ravi.db", bytes: 600 * mb },
      { source: "/other/b/chat.db", bytes: 600 * mb },
    ]);
    const device = (path: string) => (path.startsWith("/other") ? 2 : 1);
    // Each alone would fit in 1 GiB; together (plus the margin) they do not.
    expect(restoreSpaceShortfall("/s", m, device, () => 1024 * mb, none)).toContain("/other/a has");
  });

  test("a resumed restore does not count a staged copy that is already valid, and still counts a partial one", async () => {
    const { restoreSpaceShortfall } = await import("../update-snapshot.js");
    const m = manifest([
      { source: "/s/ravi.db", bytes: 700 * mb },
      { source: "/s/chat.db", bytes: 700 * mb },
    ]);
    const validFirst = (path: string, sha256: string) => path.endsWith("-0-x") && sha256 === "0";
    expect(
      restoreSpaceShortfall(
        "/s",
        m,
        () => 1,
        () => 1000 * mb,
        validFirst,
      ),
    ).toBeNull();
    expect(
      restoreSpaceShortfall(
        "/s",
        m,
        () => 1,
        () => 1000 * mb,
        none,
      ),
    ).toContain("/s has");
  });
});

describe("B23: after staging, a resumed restore reserves only what it still needs (renames need none)", () => {
  const mb = 1024 ** 2;
  const m = {
    id: "20261222T000000Z-abcdef-legacy",
    distribution: { from: "a".repeat(64), to: "b".repeat(64), active: null },
    files: [
      { source: "/s/ravi.db", bytes: 700 * mb, name: "0-x", sha256: "0" },
      { source: "/s/chat.db", bytes: 700 * mb, name: "1-x", sha256: "1" },
    ],
  } as unknown as UpdateSnapshotManifest;
  test("moving, restoring, cut-short and restored need no room; staging counts only the copies still missing", async () => {
    const { restoreSpaceShortfall } = await import("../update-snapshot.js");
    for (const phase of ["moving", "restoring", "cut-short", "restored"])
      expect(
        restoreSpaceShortfall(
          "/s",
          m,
          () => 1,
          () => 0,
          () => false,
          () => phase,
        ),
      ).toBeNull();
    const firstStaged = (path: string, sha256: string) => path.endsWith("-0-x") && sha256 === "0";
    expect(
      restoreSpaceShortfall(
        "/s",
        m,
        () => 1,
        () => 1000 * mb,
        firstStaged,
        () => "staging",
      ),
    ).toBeNull();
    expect(
      restoreSpaceShortfall(
        "/s",
        m,
        () => 1,
        () => 1000 * mb,
        () => false,
        () => "staging",
      ),
    ).toContain("/s has");
    // No plan yet: the whole copy.
    expect(
      restoreSpaceShortfall(
        "/s",
        m,
        () => 1,
        () => 1000 * mb,
        () => false,
        () => null,
      ),
    ).toContain("/s has");
  });
});

describe("N15: an approval names the transaction it was shown for", () => {
  test("a command copied from another transaction, or a bare flag, approves nothing", () => {
    const one = { nonce: "1f2e3d4c-aaaa-bbbb-cccc-000000000001" };
    const two = { nonce: "9a8b7c6d-aaaa-bbbb-cccc-000000000002" };
    expect(approvalToken(one)).toMatch(/^[a-f0-9]{32}$/);
    // N24: two transactions sharing the first digits never share an approval.
    const twin = { nonce: "1f2e3d4c-aaaa-bbbb-cccc-000000000009" };
    expect(approvalMatches(twin, `--accept-discard=${approvalToken(one)}`)).toBe(false);
    expect(approvalMatches(one, `--accept-discard=${approvalToken(one)}`)).toBe(true);
    expect(approvalMatches(two, `--accept-discard=${approvalToken(one)}`)).toBe(false);
    expect(approvalMatches(one, "--accept-discard")).toBe(false);
    expect(approvalMatches(one, undefined)).toBe(false);
  });
});

describe("N11: the recovery store reads local facts and authorizes nothing", () => {
  test("it refuses to pin, stage, reauthorize or activate a catalog release, and still resolves the legacy record", async () => {
    const { state, record } = home();
    const recovery = ReleaseStore.recovery(state);
    expect(recovery.policy.releases).toEqual([]);
    expect(recovery.policy.heads).toEqual({});
    const b = "b".repeat(64);
    expect(() => recovery.pin(b)).toThrow("not trusted");
    await expect(recovery.stage(b)).rejects.toThrow();
    expect(() => recovery.reauthorize(b, true)).toThrow();
    expect(() => recovery.activate(b, null, () => true)).toThrow();
    const from = recovery.rememberLegacy(record);
    expect(recovery.legacy(from)?.version).toBe("3.261213.13");
    expect(recovery.isLegacyHop({ from, to: b, active: null })).toBe(true);
    expect(() => recovery.activate(from, null, () => true)).toThrow("cannot be activated");
  });
});

describe("N12: the legacy return record is checked like every other record", () => {
  test("a record readable by others, or not owned, is refused", () => {
    const { state } = home();
    mkdirSync(join(state, "distribution"), { recursive: true, mode: 0o700 });
    const path = join(state, "distribution/legacy-returned.json");
    writeFileSync(path, JSON.stringify({ nonce: "n", pair: { from: "a", to: "b", active: null }, at: "t" }), {
      mode: 0o600,
    });
    expect(legacyReturned(state)?.at).toBe("t");
    chmodSync(path, 0o644);
    expect(() => legacyReturned(state)).toThrow("unsafe legacy return record");
    rmSync(path);
    expect(legacyReturned(state)).toBeNull();
  });
});

describe("B9/N25: the broker actually used is this installation's, and URLs are never shown with credentials", () => {
  test("a shell value of only spaces is no value; others are trimmed; the effective URL must match the file", async () => {
    const { normalizeShellBroker, requireStateBroker } = await import("./broker.js");
    const { state } = home();
    writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14222\n");
    const blank: NodeJS.ProcessEnv = { NATS_URL: "   " };
    normalizeShellBroker(blank);
    expect(blank.NATS_URL).toBeUndefined();
    const padded: NodeJS.ProcessEnv = { NATS_URL: "  nats://127.0.0.1:14222 " };
    normalizeShellBroker(padded);
    expect(padded.NATS_URL).toBe("nats://127.0.0.1:14222");
    // What the CLI would actually use (a merged "   " stays "   ") is refused before anything.
    expect(() => requireStateBroker(state, "   ")).toThrow("differs from this installation's");
    expect(() => requireStateBroker(state, "nats://127.0.0.1:4222")).toThrow("differs");
    expect(() => requireStateBroker(state, "nats://127.0.0.1:14222")).not.toThrow();
    expect(() => requireStateBroker(state, undefined)).not.toThrow();
    // N25: a credential in a URL never reaches the message.
    const secret = "pw" + Math.random().toString(36).slice(2);
    let message = "";
    try {
      requireStateBroker(state, `nats://ravi:${secret}@127.0.0.1:4222`);
    } catch (cause) {
      message = (cause as Error).message;
    }
    expect(message).toContain("differs");
    expect(message).not.toContain(secret);
  });
  test("B24: a list of URLs with two credentials, or a malformed value: the message names the sources, never a value", async () => {
    const { requireStateBroker } = await import("./broker.js");
    const { state } = home();
    writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14222\n");
    const one = "S1" + Math.random().toString(36).slice(2);
    const two = "S2" + Math.random().toString(36).slice(2);
    for (const shell of [
      `nats://u:${one}@a:4222,nats://u:${two}@b:4222`,
      `nats://u:${one}@@:x::${two}`,
      `${one} ${two}`,
    ]) {
      let message = "";
      try {
        requireStateBroker(state, shell);
      } catch (cause) {
        message = (cause as Error).message;
      }
      expect(message).toContain("differs");
      expect(message).toContain(join(state, ".env"));
      for (const value of [one, two, "a:4222", "b:4222"]) expect(message).not.toContain(value);
    }
  });
});
