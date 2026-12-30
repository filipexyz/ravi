import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { gzipSync, sleep, spawn } from "bun";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { channelFor, pack, verifyMatrix } from "../../../scripts/pack-github-release.js";
import {
  checkCatalog,
  authenticateCatalog,
  EXTERNALS,
  verifySignature,
  digest,
  hostPlatform,
  LIMITS,
  REPOSITORY,
  stem,
  validateManifest,
  validatePolicy,
  type Channel,
  type Manifest,
  type Pin,
} from "../../distribution/artifact.js";
import {
  activateFresh,
  bootstrapArgs,
  installationProcesses,
  launchEnv,
  legacyRunnerEvidence,
  planTransition,
  predecessor,
  settledLegacyRunnerEvidence,
  rollbackPackage,
  setupDaemonArgs,
} from "../../distribution/lifecycle.js";
import {
  approvalToken,
  admitRelease,
  advance,
  begin,
  finish,
  approvalMatches,
  guardedEntry,
  legacyReturned,
  markPathPending,
  pending,
  recoverable,
  recordDenial,
  requireIdle,
} from "../../distribution/journal.js";
import { PM2_CHANNELS_SHELL_COMMAND, PM2_INERT_STDIN_SHELL_COMMAND } from "../../daemon-stdin.js";
import { agreedStores } from "../../distribution/stores.js";
import { checkSavedProcesses, checkSavedTopology } from "../../distribution/saved-processes.js";
import { settleFirstHopPath } from "../../distribution/legacy-path.js";
import {
  finishFirstHopRepair,
  pathRepairPending,
  repairUnconfirmedAfterMoveMessage,
} from "../../distribution/first-hop-repair.js";
import { closeConfirmedHop, managedRuntimeSnapshot } from "../../managed-runtime-rebind.js";
import * as artifactModule from "../../distribution/artifact.js";
import { recoveryInvocation, recoveryAnswer, requireRecoveryCapabilities } from "../../distribution/lifecycle.js";
import { confirmSetup, prepareSetupEnvironment } from "../../distribution/setup.js";
import {
  buildManagedRuntimeRebindSupervisorInvocation,
  decodeManagedRuntimeRebindRequest,
  MANAGED_RUNTIME_REBIND_ENV,
  legacyFirstHop,
  recoveryStoreFor,
} from "../../managed-runtime-rebind.js";
import { recoverInterrupted, recoveryId, recoveryPlan, superviseRecovery } from "../../distribution/recovery.js";
import { monitorRunner, recentReady } from "../../channels/runner-ready.js";
import {
  pruneAbandonedStages,
  choose,
  currentId,
  legacyId,
  releaseId,
  ReleaseStore,
  type LegacyRecord,
} from "../../distribution/releases.js";
import { parsePm2Processes, type Pm2Process, releasePm2Shell } from "../../pm2.js";
import { observeRuntimeBoot, writeRuntimeBootReceipt } from "../../runtime-process-identity.js";
import {
  planUpdateSnapshot,
  restoreSpaceShortfall,
  type UpdateSnapshotManifest,
  restoreUpdateSnapshot,
  takeUpdateSnapshot,
  updateStorePaths,
  updateSnapshotUnusable,
  updateSnapshotsDir,
} from "../../update-snapshot.js";
import { readUpdateSupervisorResult, rollBackUpdate } from "../../update-rollback.js";
import { runUpdate } from "./update.js";
import { legacyTransaction } from "../../distribution/legacy-transaction.js";
import { ANCHOR_RECOVERY_WARNING, anchorNotice } from "../../distribution/anchor-notice.js";
import { resolveAccountHome } from "../../utils/account-home.js";

let root: string;
let state: string;
let store: ReleaseStore;
let main: Pin;
let next: Pin;
const fetches: string[] = [];
const read = (pin: Pin, extension: string) => readFileSync(join(root, stem(pin) + extension));

const aliases = [
  ["string-width-cjs", "string-width", "^4.2.0", "4.2.0"],
  ["strip-ansi-cjs", "strip-ansi", "^6.0.1", "6.0.1"],
  ["wrap-ansi-cjs", "wrap-ansi", "^7.0.0", "7.0.0"],
  ["undici8", "undici", "8.10.2", "8.10.2"],
];

const ALIAS_HOLDER = "@anthropic-ai/claude-agent-sdk";

// These fixtures have real file formats only where the static verifier inspects them.
// They are never loaded or executed and do not demonstrate a working release.
function fixture(channel: Channel, version: string, mutate?: (dir: string) => void): Pin {
  const dir = join(root, version);
  const [os, cpu] = hostPlatform().split("-");
  const side = "dist/sidecars/whatsapp/";
  const files = [
    "dist/bundle/bridge-stdio.js",
    "dist/bundle/bridge-hook.js",
    "dist/bundle/codex-hook.js",
    "dist/bundle/app-script-runner.js",
    "dist/bundle/watch-local-state.js",
    "dist/bundle/watch-local-state.md",
    "bin/ravi",
    "dist/bundle/index.js",
    "dist/bundle/internal-plugins.json",
    "dist/tui/index.js",
    side + "SHA256SUMS",
    side + "SOURCE.md",
    side + "LICENSE-GPL-3.0",
    side + "THIRD_PARTY_NOTICES.md",
    side + `${os}-${cpu === "x64" ? "amd64" : cpu}/ravi-whatsapp-sidecar`,
  ];
  const binary = Buffer.alloc(128);
  if (os === "darwin") {
    binary.writeUInt32LE(0xfeedfacf);
    binary.writeUInt32LE(cpu === "arm64" ? 0x0100000c : 0x01000007, 4);
  } else {
    binary.writeUInt32BE(0x7f454c46);
    binary[4] = 2;
    binary[5] = 1;
    binary.writeUInt16LE(cpu === "arm64" ? 183 : 62, 18);
  }
  for (const name of files) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    const data =
      name === "bin/ravi"
        ? readFileSync(join(import.meta.dir, "../../../bin/ravi"))
        : name.endsWith("-sidecar")
          ? binary
          : name.endsWith(".json")
            ? "{}"
            : "// synthetic " + channel + version + name + "\nexport const fixture = true;\n";
    writeFileSync(join(dir, name), data, { mode: 0o700 });
  }
  const dependencies = Object.fromEntries(EXTERNALS.map((name) => [name, "^1.0.0"]));
  const native = ["@opentui/core-", "@anthropic-ai/claude-agent-sdk-"].map((prefix) => prefix + os + "-" + cpu);
  for (const name of [...EXTERNALS, ...native, ...aliases.map((row) => row[0])]) {
    const sub = join(dir, "node_modules", name);
    mkdirSync(sub, { recursive: true });
    const alias = aliases.find((row) => row[0] === name);
    // The aliases hang off a package that the verifier always walks (a runtime
    // external). e2b held them before it moved into the bundle (24c78a7).
    const requires =
      name === ALIAS_HOLDER
        ? Object.fromEntries(aliases.map(([key, dep, range]) => [key, "npm:" + dep + "@" + range]))
        : {};
    writeFileSync(
      join(sub, "package.json"),
      JSON.stringify({
        name: alias?.[1] ?? name,
        version: alias?.[3] ?? "1.0.0",
        dependencies: requires,
      }),
    );
    if (native.includes(name)) writeFileSync(join(sub, "platform.bin"), binary, { mode: 0o700 });
    else writeFileSync(join(sub, "index.js"), "export default {};");
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "ravi.bot", version, dependencies }));
  mutate?.(dir);
  return pack(dir, root, channel, (channel === "latest" ? "a" : "b").repeat(40));
}

async function github(url: string) {
  fetches.push(url);
  // The fixtures publish only the raw payload: the consumer asks for .bin.gz first
  // and falls back to .bin on 404 (the gzip path has its own test).
  if (url.endsWith(".bin.gz")) return new Response(null, { status: 404 });
  for (const pin of [main, next]) {
    const prefix = `https://github.com/filipexyz/ravi/releases/download/v${pin.version}/${stem(pin)}`;
    for (const ext of [".bin", ".json"]) if (url === prefix + ext) return new Response(read(pin, ext));
  }
  throw new Error("unexpected network destination");
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ravi-dist-test-")));
  state = join(root, "state");
  mkdirSync(state);
  main = fixture("latest", "3.261201.1");
  next = fixture("next", "3.261201.2");
  store = new ReleaseStore(
    state,
    validatePolicy(
      {
        repository: REPOSITORY,
        heads: { latest: main.version, next: next.version },
        releases: [main, next],
      },
      hostPlatform(),
    ),
  );
  fetches.length = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function saved(list: Pm2Process[], bun = "/fixture/bun") {
  return list.map((p) => ({
    name: p.name,
    pm_exec_path: p.execPath,
    pm_cwd: p.cwd,
    args: p.args,
    exec_interpreter: p.interpreter,
    node_args: [
      "-c",
      releasePm2Shell(p.name, p.cwd!) ??
        (p.name === "ravi" ? PM2_INERT_STDIN_SHELL_COMMAND : PM2_CHANNELS_SHELL_COMMAND),
    ],
    RAVI_BUNDLE: join(p.cwd!, "dist/bundle/index.js"),
    RAVI_PM2_EXECUTABLE: bun,
    RAVI_DAEMON_CWD: p.cwd,
    RAVI_STATE_DIR: state,
  }));
}

function boot(
  cwd: string,
  version: string,
  pid: number,
  name: "ravi" | "ravi-channels" = "ravi",
  bun = "/fixture/bun",
): Pm2Process {
  const bundlePath = join(cwd, "dist/bundle/index.js");
  const startedAt = Date.now() + 1000;
  writeRuntimeBootReceipt(
    {
      ...observeRuntimeBoot({ bundlePath, runningVersion: version, envFile: join(state, ".env"), now: startedAt }),
      name,
      schemaVersion: 1,
      storeHash: agreedStores(state, {}),
      pid,
      startedAt,
      runnerReady: name === "ravi-channels",
      readyAt: Date.now(),
    },
    state,
  );
  const [registration] = saved(
    [
      {
        name,
        pm_id: pid,
        pid,
        cwd,
        interpreter: "/bin/sh",
        cpu: 0,
        memory: 0,
        status: "online",
        execPath: name === "ravi" ? bundlePath : bun,
        args: name === "ravi" ? ["daemon", "run"] : [bundlePath, "channels", "run"],
      },
    ],
    bun,
  );
  return parsePm2Processes(
    JSON.stringify([
      {
        name,
        pm_id: pid,
        pid,
        pm2_env: {
          ...registration,
          status: "online",
          created_at: startedAt,
          pm_uptime: startedAt,
        },
      },
    ]),
  )[0]!;
}

describe("independent GitHub authorizations", () => {
  it("keeps latest and next independent even when dev is newer and the saved channel differs", () => {
    const p = store.policy;
    expect(choose(p, undefined, {})).toEqual(main);
    expect(choose(p, "next", {})).toEqual(next);
    expect(choose(p, "latest", { next: true })).toEqual(next);
    expect(choose(p, "next", { stable: true })).toEqual(main);
    expect(choose(p, "next", { version: "v" + next.version })).toEqual(next);
    expect(() => choose(p, "latest", { version: next.version })).toThrow("not authorized for this channel");
    expect(() => choose(p, "next", { version: main.version })).toThrow("not authorized for this channel");
    expect(() => choose(p, "next", { stable: true, next: true })).toThrow("conflicting selectors");
    expect(() => choose({ ...p, heads: { latest: main.version } }, "next", {})).toThrow("paused");
    expect(() => validatePolicy({ ...p, heads: { latest: next.version } }, hostPlatform())).toThrow(
      "invalid channel head",
    );
    expect(() => validatePolicy({ ...p, releases: [...p.releases, main] }, hostPlatform())).toThrow(
      "ambiguous version",
    );
    expect(() => hostPlatform("linux", "x64", false)).toThrow("requires verified glibc");
    expect(() => hostPlatform("win32", "x64")).toThrow("unsupported OS");
    expect(hostPlatform("linux", "arm64", true)).toBe("linux-arm64-gnu");
  });

  it("rejects an untrusted replacement even with its own matching hash, before reading any payload", async () => {
    const forged = JSON.parse(read(main, ".json").toString());
    forged.sha256 = digest(Buffer.from("replacement"));
    const calls: string[] = [];
    await expect(
      store.stage(main.sha256, async (url) => {
        calls.push(url);
        return new Response(JSON.stringify(forged));
      }),
    ).rejects.toThrow("independent pin");
    expect(calls.length).toBe(1);
    expect(currentId(state)).toBeNull();
    await expect(store.stage("0".repeat(64), github)).rejects.toThrow("trusted");
    expect(fetches).toEqual([]);
  });

  it("rejects mismatched authenticated metadata, path aliases, links and excessive extraction", () => {
    const m: Manifest = JSON.parse(read(main, ".json").toString());
    const invalid = (
      changes: Partial<Manifest>,
      reason = "origin, branch, channel, version, commit or platform mismatch",
    ) => {
      const data = Buffer.from(JSON.stringify({ ...m, ...changes }));
      expect(() => validateManifest(data, { ...main, sha256: digest(data) })).toThrow(reason);
    };
    invalid({ branch: "dev" });
    invalid({ channel: "next" });
    invalid({ repository: "other/repo" });
    invalid({ version: next.version });
    invalid({ commit: next.commit });
    invalid({ platform: main.platform === "linux-x64-gnu" ? "darwin-x64" : "linux-x64-gnu" });
    invalid({ bytes: LIMITS.total + 1 }, "invalid payload limits");
    invalid({ files: Array(LIMITS.files + 1).fill(null) }, "invalid payload limits");
    invalid({ files: [{ ...m.files[0], bytes: LIMITS.file + 1 }] }, "invalid file entry");
    invalid({ files: [...m.files, m.files[0]] }, "file collision");
    invalid({ files: [...m.files, { ...m.files[0], path: "bin/RAVI" }] }, "invalid file path");
    invalid({ files: [{ ...m.files[0], type: "symlink" } as Manifest["files"][number]] }, "invalid file entry");
    for (const path of [
      "../other",
      "/etc/foo",
      "dist/../../escape",
      "dist/a\\b",
      "dist/./x",
      "dist/" + "a/".repeat(34) + "x",
    ]) {
      invalid(
        { files: [{ ...m.files[0], path }, ...m.files.slice(1)] },
        path.startsWith("dist/") ? "unsafe or excessive" : "invalid file path",
      );
    }
    expect(() => validateManifest(Buffer.alloc(LIMITS.manifest + 1), main)).toThrow("independent pin");
  });

  it("does not activate or leave a partial cache after transfer failures", async () => {
    const raw = read(main, ".bin");
    const corrupt = Buffer.from(raw);
    corrupt[0] ^= 1;
    for (const data of [corrupt, raw.subarray(1), Buffer.concat([raw, raw])]) {
      await expect(
        store.stage(main.sha256, async (url) => (url.endsWith(".bin") ? new Response(data) : github(url))),
      ).rejects.toThrow(data.length > raw.length ? "download limit exceeded" : "payload digest mismatch");
      expect(readdirSync(join(store.base, "releases"))).toEqual([]);
      expect(currentId(state)).toBeNull();
    }
    await expect(store.stage(main.sha256, async () => new Response(null, { status: 404 }))).rejects.toThrow(
      "release asset unavailable",
    );
  });

  it("stages through the per-file fsync fallback when no filesystem sync runs", async () => {
    const calls: string[] = [];
    store.syncFilesystem = (dir) => {
      calls.push(dir);
      return false;
    };
    const staged = await store.stage(main.sha256, github);
    expect(calls).toHaveLength(1);
    expect(staged.version).toBe(main.version);
    expect(store.local(main.sha256).version).toBe(main.version);
  });

  it("accepts a gzip transport and checks the decompressed bytes", async () => {
    const raw = read(main, ".bin");
    const gz = (data: Uint8Array) => new Response(gzipSync(new Uint8Array(data)));
    const corrupt = Buffer.from(raw);
    corrupt[0] ^= 1;
    await expect(
      store.stage(main.sha256, async (url) => (url.endsWith(".bin.gz") ? gz(corrupt) : github(url))),
    ).rejects.toThrow("payload digest mismatch");
    expect(readdirSync(join(store.base, "releases"))).toEqual([]);
    await expect(
      store.stage(main.sha256, async (url) => (url.endsWith(".bin.gz") ? gz(Buffer.concat([raw, raw])) : github(url))),
    ).rejects.toThrow("download limit exceeded");
    expect(readdirSync(join(store.base, "releases"))).toEqual([]);
    const staged = await store.stage(main.sha256, async (url) => {
      if (url.endsWith(".bin.gz")) return gz(raw);
      if (url.endsWith(".bin")) throw new Error("raw payload must not be requested when .bin.gz exists");
      return github(url);
    });
    expect(staged.version).toBe(main.version);
  });
});

describe("activation, migration and recovery without a registry", () => {
  it("requires a fresh state and successful CLI health before the first activation", async () => {
    await store.stage(next.sha256, github);
    expect(() =>
      activateFresh(
        store,
        next.sha256,
        () => [],
        () => false,
      ),
    ).toThrow("health");
    expect(currentId(state)).toBeNull();
    writeFileSync(join(state, "ravi.db"), "not fresh");
    expect(() =>
      activateFresh(
        store,
        next.sha256,
        () => [],
        () => true,
      ),
    ).toThrow("existing state");
    expect(currentId(state)).toBeNull();
  });

  it("rejects drift and unverified migration before stopping any process", async () => {
    await store.stage(main.sha256, github);
    await store.stage(next.sha256, github);
    const global = join(root, "legacy/node_modules/ravi.bot");
    cpSync(join(root, main.version), global, { recursive: true });
    const live = boot(global, main.version, 101);
    // B13 (inverted on 22/12): a global install whose version is NOT an eligible legacy one is refused,
    // pinned in the catalog or not; the managed predecessor keeps its own rehearsal below.
    // The default list is now the generated inventory (3.261116.4 to 3.261213.13), which includes this fixture's
    // version; the narrow list keeps the case of a version outside it.
    expect(() => planTransition(store, next.sha256, [live], ["3.261213.13"])).toThrow("legacy version not eligible");
    // The eligible legacy path (unpinned): drift is still refused before anything stops.
    const unpinned = new ReleaseStore(state, { ...store.policy, releases: [next] });
    const plan = planTransition(unpinned, next.sha256, [live], [main.version]);
    expect(plan.distribution?.active).toBeNull();
    expect(plan.distribution?.to).toBe(next.sha256);
    expect(unpinned.legacy(plan.distribution!.from)?.version).toBe(main.version);
    expect(() => planTransition(unpinned, next.sha256, [{ ...live, pid: 202 }], [main.version])).toThrow(
      "previous release has no authorized",
    );
    // Drift on the legacy path: the package on disk no longer is the bundle the live daemon booted.
    writeFileSync(join(global, "dist/bundle/index.js"), "different boot");
    expect(() => planTransition(unpinned, next.sha256, [live], [main.version])).toThrow();
    expect(currentId(state)).toBeNull();
  });

  it("the first hop copies only the state: the new release never runs or reuses a file of the legacy package", async () => {
    await store.stage(main.sha256, github);
    await store.stage(next.sha256, github);
    const legacyRoot = join(root, "legacy/node_modules/ravi.bot");
    cpSync(join(root, main.version), legacyRoot, { recursive: true });
    const legacyReal = realpathSync(legacyRoot);
    const unpinned = new ReleaseStore(state, { ...store.policy, releases: [next] });
    const plan = planTransition(unpinned, next.sha256, [boot(legacyRoot, main.version, 101)], [main.version]);
    // A (the legacy package) is only the way back; it is never what B launches.
    expect(realpathSync(plan.packageRoot)).toBe(legacyReal);
    const candidate = unpinned.local(next.sha256);
    const env = launchEnv(candidate, state, process.execPath, {});
    for (const path of [candidate.cwd, candidate.bundlePath, env.RAVI_BUNDLE, env.RAVI_DAEMON_CWD])
      expect(realpathSync(path!).startsWith(legacyReal)).toBe(false);
    // No file of the new release is, or resolves into, the legacy package (no link, no shared copy).
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() && !e.isSymbolicLink() ? walk(join(dir, e.name)) : [join(dir, e.name)],
      );
    for (const file of walk(candidate.cwd)) expect(realpathSync(file).startsWith(legacyReal)).toBe(false);
  });

  it("detects tampering in the retained package and refuses untrusted pointers", async () => {
    const previous = await store.stage(main.sha256, github);
    const active = await store.stage(next.sha256, github);
    store.activate(next.sha256, null, () => true);
    expect(releaseId(state, active.cwd)).toBe(next.sha256);
    expect(() => releaseId(join(root, "elsewhere"), active.cwd)).toThrow("wrong state directory");
    const pair = { from: main.sha256, to: next.sha256, active: main.sha256 };
    writeFileSync(previous.bundlePath, "corrupt cache");
    expect(() => rollbackPackage(store, pair, main.version, next.version)).toThrow("unexpected package entry");
    symlinkSync(previous.bundlePath, join(active.cwd, "dist/extra"));
    expect(() => store.local(next.sha256)).toThrow("unexpected package entry");
    expect(currentId(state)).toBe(next.sha256);
  });

  for (const from of ["latest", "next"] as const) {
    it(`retains the ${from} channel on failure and interruption, then switches and restores offline`, async () => {
      const [a, b] = from === "latest" ? [main, next] : [next, main];
      const previous = await store.stage(a.sha256, github);
      activateFresh(
        store,
        a.sha256,
        () => [],
        (path) => path === previous.bundlePath,
      );
      const candidate = await store.stage(b.sha256, github);
      const offline = new ReleaseStore(state, store.policy);
      expect(offline.current()).toEqual(a);
      expect(() => offline.activate(b.sha256, a.sha256, () => false)).toThrow("health");
      expect(() =>
        offline.activate(b.sha256, a.sha256, () => {
          throw new Error("interrupted");
        }),
      ).toThrow("interrupted");
      expect(() => offline.activate(b.sha256, null, () => true)).toThrow("changed");
      expect(new ReleaseStore(state, store.policy).current()).toEqual(a);
      const old = boot(previous.cwd, a.version, 11);
      const plan = planTransition(offline, b.sha256, [old]);
      const db = join(state, "ravi.db");
      writeFileSync(db, "before");
      writeFileSync(db + "-wal", "wal before");
      const snapshot = takeUpdateSnapshot({
        stateDir: state,
        stores: updateStorePaths(state, {}),
        method: "copy",
        previousRelease: a.version,
        targetRelease: b.version,
        distribution: plan.distribution,
      });
      writeFileSync(db, "after");
      writeFileSync(db + "-wal", "wal after");
      offline.activate(b.sha256, a.sha256, (path) => path === candidate.bundlePath);
      expect(offline.current()).toEqual(b);
      const active = boot(candidate.cwd, b.version, 22);
      const processes: Pm2Process[] = [active];
      const commands: string[] = [];
      const outcome = await rollBackUpdate({
        stateDir: state,
        dumpPath: join(root, "dump.pm2"),
        releaseStore: offline,
        plan,
        manifest: snapshot,
        bunPath: "/fixture/bun",
        previousProcesses: [{ name: "ravi", status: "online", pid: 22, createdAt: active.createdAt! }],
        getProcesses: () => processes,
        pidAlive: () => false,
        legacyServices: () => [],
        acquireOwnership: () => ({ release() {} }),
        settleLeftovers: () => "none",
        schemaPhase: () => "ready",
        stabilityWindowMs: 0,
        log: () => {},
        env: { HOME: root, RAVI_STATE_DIR: state },
        run: async (bin, args) => {
          commands.push([bin, ...args].join(" "));
          if (bin === "pm2" && args[0] === "delete") processes.length = 0;
          else if (bin === "/fixture/bun" && args[3] === previous.bundlePath && args[4] === "daemon") {
            processes.push(boot(previous.cwd, a.version, 33));
          } else if (bin !== "pm2" || args[0] !== "save") throw new Error("unexpected subprocess");
          if (args[0] === "save") writeFileSync(join(root, "dump.pm2"), JSON.stringify(saved(processes)));
          return { success: true, output: "" };
        },
      });
      expect(outcome.ok ? true : outcome.message).toBe(true);
      expect(commands).toEqual([
        "pm2 delete 22",
        "pm2 save --force",
        `/fixture/bun --no-install --no-env-file --config=/dev/null ${previous.bundlePath} daemon start`,
        "pm2 save --force",
      ]);
      expect(readFileSync(db, "utf8")).toBe("before");
      expect(readFileSync(db + "-wal", "utf8")).toBe("wal before");
      expect(offline.current()).toEqual(a);
      // Two releases: manifest, .bin.gz (absent in the fixtures) and .bin each.
      expect(fetches.length).toBe(6);
      expect(fetches.every((url) => url.startsWith("https://github.com/filipexyz/ravi/releases/download/v"))).toBe(
        true,
      );
    });
  }

  for (const [readyAfterMs, bootedVersion] of [
    [70_000, "previous"],
    [null, "previous"],
    [null, "other"],
  ] as const) {
    it(`rollback waits for a slow previous daemon and brings the runner back only once that daemon is ready (${readyAfterMs === null ? "never ready" : "ready after 70 s"}, ${bootedVersion} release)`, async () => {
      const [a, b] = [next, main];
      const previous = await store.stage(a.sha256, github);
      activateFresh(
        store,
        a.sha256,
        () => [],
        (path) => path === previous.bundlePath,
      );
      const candidate = await store.stage(b.sha256, github);
      const offline = new ReleaseStore(state, store.policy);
      const oldDaemon = boot(previous.cwd, a.version, 11);
      const oldRunner = boot(previous.cwd, a.version, 12, "ravi-channels");
      const plan = planTransition(offline, b.sha256, [oldDaemon, oldRunner]);
      expect(plan.channelsOnline).toBe(true);
      const db = join(state, "ravi.db");
      writeFileSync(db, "before");
      const snapshot = takeUpdateSnapshot({
        stateDir: state,
        stores: updateStorePaths(state, {}),
        method: "copy",
        previousRelease: a.version,
        targetRelease: b.version,
        distribution: plan.distribution,
      });
      writeFileSync(db, "after");
      offline.activate(b.sha256, a.sha256, (path) => path === candidate.bundlePath);
      const active = boot(candidate.cwd, b.version, 22);
      const processes: Pm2Process[] = [active];
      const commands: string[] = [];
      let now = 0;
      let daemonStartedAt: number | null = null;
      const events: Array<[string, string]> = [];
      const outcome = await rollBackUpdate({
        stateDir: state,
        dumpPath: join(root, "dump.pm2"),
        releaseStore: offline,
        plan,
        manifest: snapshot,
        bunPath: "/fixture/bun",
        previousProcesses: [{ name: "ravi", status: "online", pid: 22, createdAt: active.createdAt! }],
        getProcesses: () => processes,
        pidAlive: () => false,
        legacyServices: () => [],
        acquireOwnership: () => ({ release() {} }),
        settleLeftovers: () => "none",
        // The restored daemon boots slowly: `owned` until readyAfterMs past its start (or forever).
        schemaPhase: (process) =>
          process.name !== "ravi" || daemonStartedAt === null
            ? "ready"
            : readyAfterMs !== null && now - daemonStartedAt >= readyAfterMs
              ? "ready"
              : "owned",
        stabilityWindowMs: 0,
        log: () => {},
        progress: (code, text) => events.push([code, text]),
        now: () => now,
        wait: async (ms) => {
          now += ms;
        },
        env: { HOME: root, RAVI_STATE_DIR: state },
        run: async (bin, args) => {
          commands.push([bin, ...args].join(" "));
          if (bin === "pm2" && args[0] === "delete") processes.length = 0;
          else if (bin === "/fixture/bun" && args[3] === previous.bundlePath && args[4] === "daemon") {
            // "other": what PM2 runs is not the release the rollback started (another version in its receipt).
            processes.push(boot(previous.cwd, bootedVersion === "previous" ? a.version : "3.0.0", 33));
            daemonStartedAt = now;
          } else if (bin === "/fixture/bun" && args[3] === previous.bundlePath && args[4] === "channels") {
            processes.push(boot(previous.cwd, a.version, 34, "ravi-channels"));
          } else if (bin !== "pm2" || args[0] !== "save") throw new Error("unexpected subprocess");
          if (args[0] === "save") writeFileSync(join(root, "dump.pm2"), JSON.stringify(saved(processes)));
          return { success: true, output: "" };
        },
      });
      const runnerStart = `/fixture/bun --no-install --no-env-file --config=/dev/null ${previous.bundlePath} channels start`;
      if (readyAfterMs !== null) {
        // A fixed 60 s declared this return failed and left the runner down (30/12/2026).
        expect(outcome.ok ? true : outcome.message).toBe(true);
        expect(commands).toContain(runnerStart);
        // Progress on the terminal: the return, then the daemon's wait every 15 s (70 s: four times), no path.
        expect(events[0]?.[0]).toBe("rollback-start");
        expect(events.filter(([code]) => code === "rollback-daemon-wait").length).toBe(4);
        expect(events.some(([code]) => code === "restore")).toBe(true);
        expect(events.every(([, text]) => !text.includes(state))).toBe(true);
      } else if (bootedVersion === "previous") {
        // The expected daemon, still not ready at its bound: no runner against it; the step says it may still come.
        expect(outcome.ok ? null : outcome.step).toBe("boot");
        expect(outcome.ok ? "" : outcome.message).toContain("did not report ready on that state within 150 s");
        expect(outcome.ok ? "" : outcome.message).toContain("The channel runner was not started");
        expect(outcome.ok ? "" : outcome.message).toContain("then run `ravi channels start`");
        expect(commands).not.toContain(runnerStart);
        expect(processes.some((p) => p.name === "ravi-channels")).toBe(false);
      } else {
        // A daemon of another release is a failed start that gets no intake.
        expect(outcome.ok ? null : outcome.step).toBe("start");
        expect(outcome.ok ? "" : outcome.message).toContain("PM2 does not run its daemon");
        expect(commands).not.toContain(runnerStart);
      }
      expect(readFileSync(db, "utf8")).toBe("before");
    });
  }

  for (const respawn of ["same-registration", "new-registration"] as const) {
    it(`removes a target PM2 restarts under the same registration during the rollback, and refuses a new registration (${respawn})`, async () => {
      const [a, b] = [next, main];
      const previous = await store.stage(a.sha256, github);
      activateFresh(
        store,
        a.sha256,
        () => [],
        (path) => path === previous.bundlePath,
      );
      const candidate = await store.stage(b.sha256, github);
      const offline = new ReleaseStore(state, store.policy);
      const old = boot(previous.cwd, a.version, 11);
      const plan = planTransition(offline, b.sha256, [old]);
      const db = join(state, "ravi.db");
      writeFileSync(db, "before");
      const snapshot = takeUpdateSnapshot({
        stateDir: state,
        stores: updateStorePaths(state, {}),
        method: "copy",
        previousRelease: a.version,
        targetRelease: b.version,
        distribution: plan.distribution,
      });
      writeFileSync(db, "after");
      offline.activate(b.sha256, a.sha256, (path) => path === candidate.bundlePath);
      const active = boot(candidate.cwd, b.version, 22);
      // PM2 restarts the crashing target after the rollback recorded it: same pm_id, new pid and start time; the
      // same creation time (the same registration) or a new one (another registration under the same pm_id).
      const restarted: Pm2Process = {
        ...active,
        pid: 23,
        startedAt: (active.startedAt ?? 0) + 5_000,
        createdAt: respawn === "same-registration" ? active.createdAt : (active.createdAt ?? 0) + 1,
      };
      const processes: Pm2Process[] = [active];
      const alive = new Set([22, 23]);
      const commands: string[] = [];
      const outcome = await rollBackUpdate({
        stateDir: state,
        dumpPath: join(root, "dump.pm2"),
        releaseStore: offline,
        plan,
        manifest: snapshot,
        bunPath: "/fixture/bun",
        previousProcesses: [{ name: "ravi", status: "online", pid: 22, createdAt: active.createdAt! }],
        getProcesses: () => {
          // The rollback journaled what it removes: PM2 restarts the target from here on.
          if (pending(state)?.phase === "rollback" && processes[0]?.pid === 22) {
            processes[0] = restarted;
            alive.delete(22);
          }
          return processes;
        },
        pidAlive: (pid) => alive.has(pid),
        legacyServices: () => [],
        acquireOwnership: () => ({ release() {} }),
        settleLeftovers: () => "none",
        schemaPhase: () => "ready",
        stabilityWindowMs: 0,
        log: () => {},
        env: { HOME: root, RAVI_STATE_DIR: state },
        run: async (bin, args) => {
          commands.push([bin, ...args].join(" "));
          if (bin === "pm2" && args[0] === "delete") {
            processes.length = 0;
            alive.clear();
          } else if (bin === "/fixture/bun" && args[3] === previous.bundlePath && args[4] === "daemon") {
            processes.push(boot(previous.cwd, a.version, 33));
          } else if (bin !== "pm2" || args[0] !== "save") throw new Error("unexpected subprocess");
          if (args[0] === "save") writeFileSync(join(root, "dump.pm2"), JSON.stringify(saved(processes)));
          return { success: true, output: "" };
        },
      });
      if (respawn === "same-registration") {
        expect(outcome.ok ? true : outcome.message).toBe(true);
        expect(commands[0]).toBe("pm2 delete 22");
        expect(readFileSync(db, "utf8")).toBe("before");
        expect(offline.current()).toEqual(a);
        expect(pending(state)).toBeNull();
      } else {
        expect(outcome.ok).toBe(false);
        expect(outcome.ok ? "" : outcome.message).toContain("registration changed before removal");
        // Nothing was removed and the state B wrote stays.
        expect(commands.some((c) => c.startsWith("pm2 delete"))).toBe(false);
        expect(readFileSync(db, "utf8")).toBe("after");
      }
    });
  }

  for (const phase of ["rollback", "restored"] as const) {
    for (const name of ["ravi", "ravi-channels"] as const) {
      it(`journals the new pid of a ${name} PM2 restarts under the same registration in ${phase}, without restoring twice`, async () => {
        const [a, b] = [next, main];
        const previous = await store.stage(a.sha256, github);
        activateFresh(
          store,
          a.sha256,
          () => [],
          (path) => path === previous.bundlePath,
        );
        const candidate = await store.stage(b.sha256, github);
        const offline = new ReleaseStore(state, store.policy);
        const oldDaemon = boot(previous.cwd, a.version, 11);
        const oldRunner = boot(previous.cwd, a.version, 12, "ravi-channels");
        const plan = planTransition(offline, b.sha256, [oldDaemon, oldRunner]);
        const db = join(state, "ravi.db");
        writeFileSync(db, "before");
        const snapshot = takeUpdateSnapshot({
          stateDir: state,
          stores: updateStorePaths(state, {}),
          method: "copy",
          previousRelease: a.version,
          targetRelease: b.version,
          distribution: plan.distribution,
        });
        writeFileSync(db, "after");
        offline.activate(b.sha256, a.sha256, (path) => path === candidate.bundlePath);
        const previousProcesses = [
          { name: "ravi" as const, status: "online", pid: 11, createdAt: oldDaemon.createdAt! },
          { name: "ravi-channels" as const, status: "online", pid: 12, createdAt: oldRunner.createdAt! },
        ];
        // rollback: B's processes run on B's writes. restored: a rollback already put the snapshot back and started A,
        // then stopped short; the resumed rollback removes A's processes and never restores again.
        let processes: Pm2Process[];
        if (phase === "rollback") {
          processes = [boot(candidate.cwd, b.version, 22), boot(candidate.cwd, b.version, 24, "ravi-channels")];
        } else {
          begin(
            state,
            plan.distribution!,
            previousProcesses,
            [boot(candidate.cwd, b.version, 122), boot(candidate.cwd, b.version, 124, "ravi-channels")],
            snapshot,
          );
          writeFileSync(db, "before");
          advance(state, "restored");
          processes = [boot(previous.cwd, a.version, 22), boot(previous.cwd, a.version, 24, "ravi-channels")];
        }
        const target = processes.find((p) => p.name === name)!;
        const restarted: Pm2Process = { ...target, pid: target.pid + 1000, startedAt: (target.startedAt ?? 0) + 5_000 };
        const alive = new Set(processes.map((p) => p.pid));
        const awaited = new Set<number>();
        const journaledAtDelete: Record<string, number[]> = {};
        let restores = 0;
        const commands: string[] = [];
        const outcome = await rollBackUpdate({
          stateDir: state,
          dumpPath: join(root, "dump.pm2"),
          releaseStore: offline,
          plan,
          manifest: phase === "rollback" ? snapshot : null,
          bunPath: "/fixture/bun",
          previousProcesses,
          getProcesses: () => {
            // PM2 restarts it once the rollback journaled what it removes.
            const at = processes.findIndex((p) => p.pid === target.pid);
            if (at >= 0 && pending(state)?.removing.some((r) => r.pid === target.pid)) {
              processes[at] = restarted;
              alive.delete(target.pid);
              alive.add(restarted.pid);
            }
            return processes;
          },
          pidAlive: (pid) => {
            awaited.add(pid);
            return alive.has(pid);
          },
          legacyServices: () => [],
          acquireOwnership: () => ({ release() {} }),
          restore: () => {
            restores += 1;
            writeFileSync(db, "before");
            return { candidateDir: join(root, "candidate"), restoredAt: new Date().toISOString() };
          },
          settleLeftovers: () => "none",
          schemaPhase: () => "ready",
          stabilityWindowMs: 0,
          log: () => {},
          env: { HOME: root, RAVI_STATE_DIR: state },
          run: async (bin, args) => {
            commands.push([bin, ...args].join(" "));
            if (bin === "pm2" && args[0] === "delete") {
              journaledAtDelete[args[1]!] = pending(state)!.removing.map((r) => r.pid);
              const at = processes.findIndex((p) => p.pm_id === Number(args[1]));
              alive.delete(processes[at]!.pid);
              processes.splice(at, 1);
            } else if (bin === "/fixture/bun" && args[3] === previous.bundlePath && args[4] === "daemon") {
              processes.push(boot(previous.cwd, a.version, 33));
            } else if (bin === "/fixture/bun" && args[3] === previous.bundlePath && args[4] === "channels") {
              processes.push(boot(previous.cwd, a.version, 34, "ravi-channels"));
            } else if (bin !== "pm2" || args[0] !== "save") throw new Error("unexpected subprocess");
            if (args[0] === "save") writeFileSync(join(root, "dump.pm2"), JSON.stringify(saved(processes)));
            return { success: true, output: "" };
          },
        });
        expect(outcome.ok ? true : outcome.message).toBe(true);
        // The new pid was in the journal before its registration was removed, and its exit was awaited.
        expect(journaledAtDelete[String(target.pm_id)]).toContain(restarted.pid);
        expect(awaited.has(restarted.pid)).toBe(true);
        expect(restores).toBe(phase === "rollback" ? 1 : 0);
        expect(readFileSync(db, "utf8")).toBe("before");
        expect(offline.current()).toEqual(a);
        expect(pending(state)).toBeNull();
      });
    }
  }

  for (const when of ["before-first-delete", "after-first-delete"] as const) {
    it(`checks both registrations before the first removal and each again before its own (${when})`, async () => {
      const [a, b] = [next, main];
      const previous = await store.stage(a.sha256, github);
      activateFresh(
        store,
        a.sha256,
        () => [],
        (path) => path === previous.bundlePath,
      );
      const candidate = await store.stage(b.sha256, github);
      const offline = new ReleaseStore(state, store.policy);
      const oldDaemon = boot(previous.cwd, a.version, 11);
      const oldRunner = boot(previous.cwd, a.version, 12, "ravi-channels");
      const plan = planTransition(offline, b.sha256, [oldDaemon, oldRunner]);
      const db = join(state, "ravi.db");
      writeFileSync(db, "before");
      const snapshot = takeUpdateSnapshot({
        stateDir: state,
        stores: updateStorePaths(state, {}),
        method: "copy",
        previousRelease: a.version,
        targetRelease: b.version,
        distribution: plan.distribution,
      });
      writeFileSync(db, "after");
      offline.activate(b.sha256, a.sha256, (path) => path === candidate.bundlePath);
      const daemon = boot(candidate.cwd, b.version, 22);
      const processes: Pm2Process[] = [daemon, boot(candidate.cwd, b.version, 24, "ravi-channels")];
      // Another registration under the daemon's pm_id (a new creation time): the runner is removed first, so the
      // daemon is the SECOND removal.
      const replaced: Pm2Process = { ...daemon, pid: 25, createdAt: (daemon.createdAt ?? 0) + 1 };
      const commands: string[] = [];
      let swapped = false;
      const outcome = await rollBackUpdate({
        stateDir: state,
        dumpPath: join(root, "dump.pm2"),
        releaseStore: offline,
        plan,
        manifest: snapshot,
        bunPath: "/fixture/bun",
        previousProcesses: [
          { name: "ravi", status: "online", pid: 11, createdAt: oldDaemon.createdAt! },
          { name: "ravi-channels", status: "online", pid: 12, createdAt: oldRunner.createdAt! },
        ],
        getProcesses: () => {
          const deleted = commands.some((c) => c.startsWith("pm2 delete"));
          if (!swapped && pending(state)?.phase === "rollback" && (when === "before-first-delete" || deleted)) {
            processes[processes.indexOf(daemon)] = replaced;
            swapped = true;
          }
          return processes;
        },
        pidAlive: () => false,
        legacyServices: () => [],
        acquireOwnership: () => ({ release() {} }),
        settleLeftovers: () => "none",
        schemaPhase: () => "ready",
        stabilityWindowMs: 0,
        log: () => {},
        env: { HOME: root, RAVI_STATE_DIR: state },
        run: async (bin, args) => {
          commands.push([bin, ...args].join(" "));
          if (bin !== "pm2" || args[0] !== "delete") throw new Error("unexpected subprocess");
          processes.splice(
            processes.findIndex((p) => p.pm_id === Number(args[1])),
            1,
          );
          return { success: true, output: "" };
        },
      });
      expect(outcome.ok).toBe(false);
      // Nothing restored either way: B's writes stay live, the snapshot stays, the journal says what is left.
      expect(readFileSync(db, "utf8")).toBe("after");
      expect(pending(state)?.phase).toBe("rollback");
      if (when === "before-first-delete") {
        expect(outcome.ok ? "" : outcome.message).toContain("registration changed before removal");
        expect(commands).toEqual([]);
      } else {
        expect(commands).toEqual(["pm2 delete 24"]);
        expect(outcome.ok ? "" : outcome.message).toContain(
          "A remoção parou no meio: ravi-channels (pm_id 24) já saiu",
        );
        expect(outcome.ok ? "" : outcome.message).toContain("o registro de ravi (pm_id 22) mudou");
      }
    });
  }
});

describe("return to a legacy global predecessor", () => {
  type FailAt = "settle" | "empty-save" | "daemon-start";
  // A is a recorded global install, never a release. `snapshot`: the hop copied A's stores before B started.
  async function legacyReturn(
    opts: {
      verifySaveFails?: boolean;
      snapshot?: boolean;
      lateWrite?: boolean;
      failAt?: FailAt;
      zeroB?: boolean;
      /** The supervisor died before any return ran (e.g. during b-boot): only the recovery runs. */
      noReturn?: boolean;
      /** The returned A's new PID holds other stores than this state's. */
      aOtherStores?: boolean;
      /** Real window floor, on a fake clock: the waited milliseconds are recorded. */
      floor?: boolean;
      /** The save that keeps A in PM2's list after a failed check fails as well. */
      rescueFails?: boolean;
      /** B11: no room for the copy-back. */
      noRoom?: boolean;
      /** B12: every PM2 read costs this much on the (fake) monotonic clock. */
      slowReadMs?: number;
      /** B12: the returned A writes no storeHash; its stores are proven by this binding (true = right one). */
      aNoStoreHash?: boolean;
      aBindingRight?: boolean;
      /** B8: the hop began with a broker run by this user's PM2 and with a channel runner. */
      topologyLocal?: boolean;
      /** PM2 persists this save (1-based) WITHOUT the broker. */
      brokerLostAtSave?: number;
    } = {},
  ) {
    const b = next;
    const a = await store.stage(main.sha256, github);
    const pkg = join(root, "global/node_modules/ravi.bot");
    cpSync(a.cwd, pkg, { recursive: true });
    const bundle = readFileSync(join(pkg, "dist/bundle/index.js"));
    const record: LegacyRecord = {
      kind: "ravi.legacy-global.v1",
      version: main.version,
      root: pkg,
      bundleSha256: digest(bundle),
      bundleBytes: bundle.length,
    };
    const offline = new ReleaseStore(state, { ...store.policy, releases: [b] });
    const from = offline.rememberLegacy(record);
    expect(from).toBe(legacyId(record));
    await store.stage(b.sha256, github);
    const candidate = offline.local(b.sha256);
    const pair = { from, to: b.sha256, active: null };
    const db = join(state, "ravi.db");
    writeFileSync(db, "A wrote this");
    const snapshot = opts.snapshot
      ? takeUpdateSnapshot({
          stateDir: state,
          stores: updateStorePaths(state, {}),
          method: "copy",
          previousRelease: main.version,
          targetRelease: b.version,
          distribution: pair,
          legacyHop: true,
        })
      : null;
    const nats: Pm2Process = {
      name: "ravi-nats",
      pm_id: 0,
      pid: 5,
      status: "online",
      cpu: 0,
      memory: 0,
      execPath: "/fixture/nats-server",
      interpreter: "none",
      cwd: root,
      args: [],
    };
    // B10: a B that died before its entry guard is a registration with no PID and no receipt.
    const active: Pm2Process = opts.zeroB
      ? { ...boot(candidate.cwd, b.version, 22), pid: 0, status: "errored" }
      : boot(candidate.cwd, b.version, 22);
    if (opts.zeroB) rmSync(join(state, "runtime-processes/ravi.json"), { force: true });
    const processes: Pm2Process[] = [nats, active];
    const commands: string[] = [];
    const dump = join(root, "dump.pm2");
    // The update's journal, as the forward hop left it when B was cut before activation.
    begin(
      state,
      pair,
      [{ name: "ravi", pid: 11, status: "online", createdAt: null }],
      [
        boot(pkg, main.version, 11),
        ...(opts.topologyLocal ? [nats, boot(pkg, main.version, 12, "ravi-channels")] : []),
      ],
      undefined,
      true,
    );
    if (snapshot) advance(state, "switching", snapshot);
    let saves = 0;
    let clock = 1_000_000;
    let waited = 0;
    let reads = 0;
    let firstWaitAt: number | null = null;
    let readsAfterFirstWait = 0;
    let fail = opts.failAt;
    let late = opts.lateWrite;
    const deps = {
      stateDir: state,
      dumpPath: dump,
      bunPath: "/fixture/bun",
      getProcesses: () => {
        if (opts.slowReadMs) clock += opts.slowReadMs;
        reads += 1;
        if (firstWaitAt !== null) readsAfterFirstWait += 1;
        return processes;
      },
      pidAlive: () => false,
      legacyServices: () => [],
      acquireOwnership: () => ({ release() {} }),
      settleLeftovers: () => {
        if (fail === "settle") {
          fail = undefined;
          throw new Error("killed before A started");
        }
        return "none" as const;
      },
      schemaPhase: () => "ready" as const,
      ...(opts.noRoom ? { restoreSpaceShortfall: () => "/s has 10 MiB free and the restore needs 1.1 GiB" } : {}),
      stabilityWindowMs: 0,
      ...(opts.floor
        ? {
            now: () => clock,
            monotonic: () => clock,
            wait: async (ms: number) => {
              firstWaitAt ??= clock;
              clock += ms;
              waited += ms;
            },
          }
        : { minimumStabilityWindowMs: 0 }),
      ...(opts.aNoStoreHash
        ? { legacyStoreBinding: () => (opts.aBindingRight ? pending(state)!.storeHash : "f".repeat(64)) }
        : {}),
      log: () => {},
      env: { HOME: root, RAVI_STATE_DIR: state },
      run: async (bin: string, args: string[]) => {
        commands.push([bin, ...args].join(" "));
        if (bin === "pm2" && args[0] === "delete") {
          // B2: B commits one more write between the return's first comparison and its removal.
          if (late) {
            late = false;
            writeFileSync(db, "B wrote this late");
          }
          processes.splice(1);
        } else if (bin === "/fixture/bun" && args[3] === join(pkg, "dist/bundle/index.js") && args[4] === "daemon") {
          if (fail === "daemon-start") {
            fail = undefined;
            return { success: false, output: "killed while starting A" };
          }
          // A's own `daemon start` restarts a stopped registration of its own instead of adding a second one.
          const stopped = processes.findIndex((p) => p.name === "ravi" && p.pid === 0);
          if (stopped >= 0) processes.splice(stopped, 1);
          processes.push(boot(pkg, main.version, 33));
          if (opts.aNoStoreHash) {
            const path = join(state, "runtime-processes/ravi.json");
            const receipt = JSON.parse(readFileSync(path, "utf8"));
            delete receipt.storeHash;
            writeFileSync(path, JSON.stringify(receipt));
          }
          if (opts.aOtherStores) {
            const path = join(state, "runtime-processes/ravi.json");
            writeFileSync(
              path,
              JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), storeHash: "f".repeat(64) }),
            );
          }
        } else if (bin !== "pm2" || args[0] !== "save") throw new Error("unexpected subprocess");
        if (args[0] === "save") {
          saves += 1;
          if (fail === "empty-save" && saves === 1) {
            fail = undefined;
            return { success: false, output: "" };
          }
          // The save after A is up fails once: the check fails, A is still what runs.
          if (opts.verifySaveFails && saves === 2) return { success: false, output: "" };
          if (opts.rescueFails && saves === 3) return { success: false, output: "" };
          const broker =
            opts.brokerLostAtSave === saves
              ? []
              : [{ name: "ravi-nats", pm_exec_path: "/fixture/nats-server", args: [], exec_interpreter: "none" }];
          writeFileSync(dump, JSON.stringify([...broker, ...saved(processes.slice(1))]));
        }
        return { success: true, output: "" };
      },
    };
    const outcome = opts.noReturn
      ? ({ ok: false, message: "no return ran" } as const)
      : await rollBackUpdate({
          ...deps,
          releaseStore: offline,
          plan: {
            previousRelease: main.version,
            method: "github",
            distribution: pair,
            packageRoot: pkg,
            channelsOnline: false,
          },
          manifest: snapshot,
          previousProcesses: [{ name: "ravi", status: "online", pid: 22, createdAt: active.createdAt! }],
        });
    const names = () => (JSON.parse(readFileSync(dump, "utf8")) as Array<{ name: string }>).map((e) => e.name);
    // The operator's recovery, as R runs it: a store that never reads the catalog (B6).
    const recover = (approved = false) =>
      recoverInterrupted(ReleaseStore.recovery(state), recoverable(state)!, {
        ...deps,
        discardWritesApproved: approved,
      });
    return {
      outcome,
      commands,
      names,
      offline,
      recover,
      db,
      snapshot,
      processes,
      pkg,
      waited: () => waited,
      elapsed: () => clock - 1_000_000,
      reads: () => reads,
      /** From the first wait of the window to now, and the PM2 reads made in that span. */
      window: () => ({ length: firstWaitAt === null ? 0 : clock - firstWaitAt, reads: readsAfterFirstWait }),
    };
  }
  const aUp = (processes: Pm2Process[]) => processes.some((p) => p.name === "ravi" && p.pid === 33);

  it("returns to A by itself, closes the transaction and saves A with its broker", async () => {
    const { outcome, names, commands } = await legacyReturn();
    // The first hop keeps its return window on merge with the F6: the list is saved WITHOUT Ravi (only the
    // broker) after B goes and before A starts; A never resurrects on a state under restore.
    const firstSave = commands.indexOf("pm2 save --force");
    const aStart = commands.findIndex((c) => c.includes("daemon start"));
    expect(firstSave).toBeGreaterThan(-1);
    expect(firstSave).toBeLessThan(aStart);
    expect(outcome.ok ? true : outcome.message).toBe(true);
    expect(currentId(state)).toBeNull();
    expect(pending(state)).toBeNull();
    expect(names()).toEqual(["ravi-nats", "ravi"]);
    // N14: a verifiable outcome, so a repeated recovery can confirm instead of failing.
    expect(legacyReturned(state)?.pair.active).toBeNull();
  });

  it("keeps A in PM2's saved list when a check after A started fails", async () => {
    const { outcome, commands, names } = await legacyReturn({ verifySaveFails: true });
    expect(outcome.ok).toBe(false);
    expect(commands.filter((c) => c === "pm2 save --force").length).toBe(3);
    expect(names()).toEqual(["ravi-nats", "ravi"]);
    expect(pending(state)?.repair).toBeUndefined();
  });

  it("B8: when the rescue save fails too, the repair is marked pending and nothing claims success", async () => {
    const { outcome } = await legacyReturn({ verifySaveFails: true, rescueFails: true });
    expect(outcome.ok).toBe(false);
    expect(pending(state)?.repair).toBe("pm2-save");
  });

  for (const failAt of ["settle", "empty-save", "daemon-start"] as const)
    it(`B1: a return without a copy, cut at ${failAt}, is finished by the recovery (no restore journal needed)`, async () => {
      const f = await legacyReturn({ snapshot: true, failAt });
      expect(f.outcome.ok).toBe(false);
      expect(pending(state)?.restore).toBe("none");
      expect(pending(state)?.snapshot).not.toBeNull();
      const again = await f.recover();
      expect(again.ok ? true : again.message).toBe(true);
      expect(pending(state)).toBeNull();
      expect(aUp(f.processes)).toBe(true);
      expect(readFileSync(f.db, "utf8")).toBe("A wrote this");
    });

  it("B1/B3: once A was being started, a resumed return removes and restores nothing again", async () => {
    // A came up, then a later check failed: the return stops with A online and the marker set.
    const f = await legacyReturn({ snapshot: true, verifySaveFails: true });
    expect(f.outcome.ok).toBe(false);
    expect(pending(state)?.aStart).toBe(true);
    expect(aUp(f.processes)).toBe(true);
    const deletes = f.commands.filter((c) => c.startsWith("pm2 delete")).length;
    const starts = f.commands.filter((c) => c.includes("daemon start")).length;
    const again = await f.recover();
    expect(again.ok ? true : again.message).toBe(true);
    // The healthy A was neither removed nor started again.
    expect(f.commands.filter((c) => c.startsWith("pm2 delete")).length).toBe(deletes);
    expect(f.commands.filter((c) => c.includes("daemon start")).length).toBe(starts);
  });

  it("B2: a write B makes after the first comparison is never handed to A without approval", async () => {
    const f = await legacyReturn({ snapshot: true, lateWrite: true });
    expect(f.outcome.ok).toBe(false);
    expect(f.outcome.ok ? "" : f.outcome.message).toContain("wrote the state before it stopped");
    // B is stopped, A was NOT started on B's state, nothing was restored or discarded.
    expect(f.commands.some((c) => c.includes("daemon start"))).toBe(false);
    expect(readFileSync(f.db, "utf8")).toBe("B wrote this late");
    // B19: the command the refusal prints is exactly the one R accepts for this transaction.
    const printed = /--accept-discard=[a-f0-9]+/.exec(f.outcome.ok ? "" : f.outcome.message)?.[0];
    expect(printed && approvalMatches(recoverable(state)!, printed)).toBe(true);
    expect((await f.recover(false)).ok).toBe(false);
    // Approved: A's state comes back and B's write is kept aside, out of the legacy updater's reach.
    const approved = await f.recover(true);
    expect(approved.ok ? true : approved.message).toBe(true);
    expect(readFileSync(f.db, "utf8")).toBe("A wrote this");
    const discarded = join(state, "distribution/discarded", f.snapshot!.id);
    expect(
      readdirSync(discarded).some((name) => readFileSync(join(discarded, name), "utf8") === "B wrote this late"),
    ).toBe(true);
  });

  it("V4: once the journal recorded a legacy first hop, an unreadable legacy record does not switch its rules off", async () => {
    const f = await legacyReturn({ snapshot: true, noReturn: true });
    const pair = pending(state)!.pair;
    expect(pending(state)?.legacy).toBe(true);
    expect(legacyFirstHop(state, pair)).toBe(true);
    const record = join(state, "distribution/legacy", pair.from + ".json");
    chmodSync(record, 0o000);
    try {
      expect(() => ReleaseStore.recovery(state).isLegacyHop(pair)).toThrow();
      // The journal decides: the forward keeps saving no Ravi during the copy, never the F6's list with A.
      expect(legacyFirstHop(state, pair)).toBe(true);
    } finally {
      chmodSync(record, 0o600);
    }
    expect(f.outcome.ok).toBe(false);
    // B21: a journal that cannot be read is never "not a legacy hop": the error goes up (the callers fail
    // closed: refusal before stopping, a return to A, or no snapshot and a return).
    const journalFile = join(state, "distribution/pending.json");
    chmodSync(journalFile, 0o000);
    try {
      expect(() => legacyFirstHop(state, pair)).toThrow();
    } finally {
      chmodSync(journalFile, 0o600);
    }
  });

  it("N14: a legacy return never closes from `restored` before A was being started", async () => {
    const f = await legacyReturn({ snapshot: true, failAt: "settle" });
    expect(f.outcome.ok).toBe(false);
    expect(pending(state)?.phase).toBe("restored");
    expect(pending(state)?.aStart).toBeUndefined();
    expect(() => finish(state, null, undefined, true)).toThrow("unconfirmed transaction");
  });

  it("B8 at the return's own empty save (T): a save that lost the local broker stops the return before any restore", async () => {
    const f = await legacyReturn({ snapshot: true, topologyLocal: true, brokerLostAtSave: 1 });
    expect(f.outcome.ok).toBe(false);
    expect(f.outcome.ok ? "" : f.outcome.message).toContain("PM2 did not persist the broker");
    expect(aUp(f.processes)).toBe(false);
    expect(pending(state)?.phase).toBe("rollback");
  });

  it("N24: a legacy return never closes from `stopping` (no success record for a return that did not happen)", async () => {
    await legacyReturn({ noReturn: true });
    expect(pending(state)?.phase).toBe("stopping");
    expect(() => finish(state, null, undefined, true)).toThrow("unconfirmed transaction");
    expect(pending(state)?.phase).toBe("stopping");
    expect(existsSync(join(state, "distribution/legacy-returned.json"))).toBe(false);
  });

  it("B6: a partial stop of a first hop is compensated with the local recovery store (no catalog read)", async () => {
    await legacyReturn({ snapshot: true, noReturn: true });
    const pair = pending(state)!.pair;
    const reads = spyOn(artifactModule, "operatorPolicy").mockImplementation(() => {
      throw new Error("catalog read");
    });
    try {
      const store = recoveryStoreFor(state, pair);
      expect(store.policy.releases).toEqual([]);
      expect(reads).toHaveBeenCalledTimes(0);
      // A managed pair keeps the catalog store.
      expect(() => recoveryStoreFor(state, { from: "a".repeat(64), to: pair.to, active: "a".repeat(64) })).toThrow(
        "catalog read",
      );
    } finally {
      reads.mockRestore();
    }
  });

  it("B6/B17: the recovery of a first hop never reads the catalog, and the test never touches the account's files", async () => {
    const f = await legacyReturn({ snapshot: true, failAt: "settle" });
    // Any catalog read fails loudly; nothing is written outside the fixture.
    const reads = spyOn(artifactModule, "operatorPolicy").mockImplementation(() => {
      throw new Error("catalog read during a first-hop recovery");
    });
    try {
      const again = await f.recover();
      expect(again.ok ? true : again.message).toBe(true);
      expect(reads).toHaveBeenCalledTimes(0);
      // The control: a catalog-backed store does read it.
      expect(() => new ReleaseStore(state)).toThrow("catalog read during a first-hop recovery");
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  it("B5: a PATH move that fails leaves the hop pending (never committed with ravi still on A); the recovery finishes it", async () => {
    await legacyReturn({ snapshot: true, noReturn: true });
    const pair = pending(state)!.pair;
    advance(state, "saved");
    advance(state, "promoting");
    // B activated (the supervisor moved the pointer), then the PATH move fails: no inode left.
    symlinkSync(`releases/${pair.to}/package`, join(state, "distribution/current"));
    const failed = settleFirstHopPath(state, () => {
      throw Object.assign(new Error("ENOSPC: no space left on device, symlink"), { code: "ENOSPC" });
    });
    expect(failed.ok).toBe(false);
    markPathPending(state);
    // Inspected BEFORE any close: still pending, nothing committed, the parent may die here.
    expect(pending(state)?.phase).toBe("promoting");
    expect(pending(state)?.pathPending).toBe(true);
    expect(existsSync(join(state, "distribution/committed.json"))).toBe(false);
    // The recovery: the move works now, and only then the hop closes.
    const done = settleFirstHopPath(state, () => "relinked");
    expect(done.ok).toBe(true);
    finish(state, pair.to, [{ name: "ravi", pid: 22, status: "online", createdAt: null }]);
    expect(pending(state)).toBeNull();
    expect(existsSync(join(state, "distribution/committed.json"))).toBe(true);
  });

  // B22: the supervisor's own close step (closeConfirmedHop, what M runs), R's repair (finishFirstHopRepair, what R
  // runs) and the return from the receipt (the recovery R runs), on ONE fixture; nothing marked or closed by hand.
  async function pathFailedHop() {
    const f = await legacyReturn({ snapshot: true, noReturn: true });
    const pair = pending(state)!.pair;
    advance(state, "saved");
    advance(state, "promoting");
    symlinkSync(`releases/${pair.to}/package`, join(state, "distribution/current"));
    // B booted and wrote its receipt (the fixture recorded A's boot last, for the journal's begin).
    f.processes[1] = boot(f.processes[1]!.cwd!, next.version, 22);
    // PM2 holds B (the fixture's live list) and its saved list says so.
    writeFileSync(
      join(root, "dump.pm2"),
      JSON.stringify([
        { name: "ravi-nats", pm_exec_path: "/fixture/nats-server", args: [], exec_interpreter: "none" },
        ...saved(f.processes.slice(1)),
      ]),
    );
    const closed = closeConfirmedHop(state, pair, managedRuntimeSnapshot(f.processes), () => {
      throw Object.assign(new Error("EACCES: permission denied, symlink"), { code: "EACCES" });
    });
    expect(closed.ok).toBe(false);
    expect(pending(state)?.pathPending).toBe(true);
    // The fixture's PIDs are not real processes, so PM2 identity (/proc, boot observation) is stood in by: every
    // recorded role online from B's own bundle. The real check runs on the VM (b5path.sh).
    const matchesTarget = (
      previous: Array<{ name: string; status: string }>,
      live: Pm2Process[],
      target: { bundlePath: string },
    ) =>
      previous
        .filter((p) => p.status === "online")
        .every((p) =>
          live.some(
            (q) =>
              q.name === p.name &&
              q.status === "online" &&
              join(q.cwd ?? "", "dist/bundle/index.js") === target.bundlePath,
          ),
        );
    const repairDeps = {
      getProcesses: () => f.processes,
      bunPath: "/fixture/bun",
      dumpPath: join(root, "dump.pm2"),
      matchesTarget: matchesTarget as never,
    };
    return { f, pair, repairDeps };
  }

  it("B22: the PATH repair closes a receipt WITHOUT the mark, and an approved return from that receipt runs", async () => {
    const { f, repairDeps } = await pathFailedHop();
    const repaired = finishFirstHopRepair(state, { ...repairDeps, relinkPath: () => "relinked" });
    expect(repaired).toEqual({ ok: true, outcome: "relinked" });
    expect(pending(state)).toBeNull();
    const receipt = JSON.parse(readFileSync(join(state, "distribution/committed.json"), "utf8"));
    expect(receipt.phase).toBe("promoting");
    expect(receipt.pathPending).toBeUndefined();
    expect(pathRepairPending(state)).toBeNull();
    // The next return from that receipt, approved, as R runs it: it reaches A.
    const back = await f.recover(true);
    expect(back.ok).toBe(true);
    expect(aUp(f.processes)).toBe(true);
    expect(existsSync(join(state, "distribution/legacy-returned.json"))).toBe(true);
  });

  it("B22: a repair after B died never insists: the transaction is recovered as an ordinary interruption (back to A)", async () => {
    const { f, repairDeps } = await pathFailedHop();
    f.processes.splice(1); // B is gone; only the broker is left.
    let relinks = 0;
    const repaired = finishFirstHopRepair(state, {
      ...repairDeps,
      relinkPath: () => {
        relinks++;
        return "relinked";
      },
    });
    expect(repaired.ok).toBe(false);
    expect(repaired.ok ? "" : repaired.kind).toBe("b-lost");
    expect(relinks).toBe(0); // the PATH is never touched for a B that is not confirmed
    expect(existsSync(join(state, "distribution/committed.json"))).toBe(false);
    // R goes on with the recovery of the same transaction: back to A, the mark dropped on leaving promoting.
    const back = await f.recover(true);
    expect(back.ok).toBe(true);
    expect(aUp(f.processes)).toBe(true);
    expect(pending(state)).toBeNull();
  });

  it("N16/N40: B lost between the first check and the close is caught on a fresh read; an unreadable PM2 decides nothing", async () => {
    const { f, repairDeps } = await pathFailedHop();
    let reads = 0;
    const dying = finishFirstHopRepair(state, {
      ...repairDeps,
      getProcesses: () => (++reads === 1 ? f.processes : f.processes.slice(0, 1)),
      relinkPath: () => "relinked",
    });
    expect(dying.ok ? "" : dying.kind).toBe("b-lost");
    expect(existsSync(join(state, "distribution/committed.json"))).toBe(false);
    expect(pending(state)?.pathPending).toBe(true);
    const unread = finishFirstHopRepair(state, {
      ...repairDeps,
      getProcesses: () => {
        throw new Error("pm2 unreadable");
      },
    });
    expect(unread.ok ? "" : unread.kind).toBe("unconfirmed");
    expect(pending(state)?.phase).toBe("promoting");
  });

  it("N43: PM2 unreadable only on the SECOND read, after the PATH move: still pending, and R says the link may have moved", async () => {
    const { f, repairDeps } = await pathFailedHop();
    let reads = 0;
    let moves = 0;
    const outcome = finishFirstHopRepair(state, {
      ...repairDeps,
      getProcesses: () => {
        reads += 1;
        if (reads === 1) return f.processes;
        throw new Error("pm2 unreadable");
      },
      relinkPath: () => {
        moves++;
        return "relinked";
      },
    });
    expect(moves).toBe(1); // the link was moved before the second read
    expect(outcome).toEqual({ ok: false, kind: "unconfirmed", reason: "pm2 unreadable", pathMayHaveMoved: true });
    expect(pending(state)?.phase).toBe("promoting");
    expect(pending(state)?.pathPending).toBe(true);
    expect(existsSync(join(state, "distribution/committed.json"))).toBe(false);
    const told = repairUnconfirmedAfterMoveMessage("pm2 unreadable", "bun ravi-bootstrap.js --recover --execute");
    expect(told).toContain("A migração continua pendente");
    expect(told).toContain('o "ravi" do PATH pode já apontar para a versão nova');
    expect(told).toContain("é seguro");
    expect(told).not.toContain("Nada foi mudado");
  });

  it("B22: a receipt written WITH the mark by an earlier build is read as a confirmed B and returns", async () => {
    const { f, repairDeps } = await pathFailedHop();
    finishFirstHopRepair(state, { ...repairDeps, relinkPath: () => "relinked" });
    const file = join(state, "distribution/committed.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), pathPending: true }), {
      mode: 0o600,
    });
    expect(pathRepairPending(state)).toBeNull();
    const back = await f.recover(true);
    expect(back.ok).toBe(true);
    expect(aUp(f.processes)).toBe(true);
  });

  // B21/B27 + the two entries of `ravi update`: the journal decides the modality; the local diagnosis comes first.
  const pm2Down = () => {
    throw new Error("pm2 unreadable");
  };
  const entry = (rollback: boolean, json: boolean, insideDaemonTree: () => boolean = pm2Down) =>
    runUpdate({ rollback, json }, { env: { ...process.env, RAVI_STATE_DIR: state }, insideDaemonTree }).then(
      () => ({ code: "OK", message: "" }),
      (error: { code?: string; message?: string }) => ({ code: String(error.code), message: String(error.message) }),
    );

  it("B21/N14: an interrupted first hop is R's at BOTH entries of ravi update, even with PM2 unreadable", async () => {
    await legacyReturn({ snapshot: true, noReturn: true });
    for (const rollback of [false, true])
      for (const json of [false, true]) {
        const answer = await entry(rollback, json);
        expect(answer.code).toBe("UPDATE_INTERRUPTED");
        expect(answer.message).toContain("bun ravi-bootstrap.js --recover");
      }
    expect(pending(state)?.phase).toBe("switching");
  });

  it("B21: a legacy journal whose local record is gone is refused in Portuguese at R and at both entries, with no catalog read", async () => {
    const f = await legacyReturn({ snapshot: true, noReturn: true });
    const tx = pending(state)!;
    rmSync(join(state, "distribution/legacy", `${tx.pair.from}.json`));
    const reads = spyOn(artifactModule, "operatorPolicy").mockImplementation(() => {
      throw new Error("catalog read");
    });
    try {
      expect(() => legacyTransaction(state, tx)).toThrow("registro local dela");
      for (const rollback of [false, true]) {
        const answer = await entry(rollback, false);
        expect(answer.code).toBe("UPDATE_INTERRUPTED");
        expect(answer.message).toContain(`distribution/legacy/${tx.pair.from}.json`);
        expect(answer.message).toContain("Nada foi mudado");
      }
      // The recovery itself (what R runs) decides by the journal too.
      const q = await f.recover(true).then(
        (outcome) => (outcome.ok ? "" : outcome.message),
        (error: Error) => error.message,
      );
      expect(q).toContain("registro local dela");
      expect(reads).toHaveBeenCalledTimes(0);
    } finally {
      reads.mockRestore();
    }
    // R itself (the distributed bootstrap), on this state: the same refusal, before anything else.
    writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14999\n");
    const r = spawnSync(
      process.execPath,
      [join(process.cwd(), "scripts/bootstrap-github-release.ts"), "--recover", "--execute"],
      {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, RAVI_STATE_DIR: state },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("registro local dela");
    expect(pending(state)?.phase).toBe("switching");
  });

  it("B27: an interrupted managed update is diagnosed before PM2 is read; a rollback without PM2 says how to restore the reading", async () => {
    await interrupt("latest", "saved");
    for (const json of [false, true]) {
      const update = await entry(false, json);
      expect(update.code).toBe("UPDATE_INTERRUPTED");
      expect(update.message).toContain("ravi update --rollback --execute");
      const rollback = await entry(true, json);
      expect(rollback.code).toBe("UPDATE_INTERRUPTED");
      expect(rollback.message).toContain("pm2 ping");
      expect(rollback.message).toContain("ravi update --rollback --execute");
      // With PM2 readable the update still refuses locally (the rollback then goes on to its own preview, which
      // reads the real PM2: not run here).
      expect((await entry(false, json, () => false)).code).toBe("UPDATE_INTERRUPTED");
    }
  });

  // B25/B26/B19: R itself (the bootstrap), on this fixture state. A stand-in `pm2` that cannot be read keeps every run
  // free of effects: R stops at its first PM2 read, after the steps under test.
  function runR(args: string[]) {
    writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14999\n");
    const bin = join(root, "r-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "pm2"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    return spawnSync(process.execPath, [join(process.cwd(), "scripts/bootstrap-github-release.ts"), ...args], {
      env: { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: root, RAVI_STATE_DIR: state },
      encoding: "utf8",
      timeout: 30_000,
    });
  }
  const anchorFirst = (stderr: string) => {
    const anchor = anchorNotice(resolveAccountHome());
    expect(stderr.startsWith(anchor.ok ? anchor.text : ANCHOR_RECOVERY_WARNING)).toBe(true);
  };
  for (const receipt of ["pending", "committed"] as const) {
    it(`B25/B26/B19 (${receipt}): R's preview shows the anchor first, then the full approval line; that line is accepted, a bare flag is not`, async () => {
      if (receipt === "pending") await legacyReturn({ snapshot: true, noReturn: true });
      else {
        const { repairDeps } = await pathFailedHop();
        expect(finishFirstHopRepair(state, { ...repairDeps, relinkPath: () => "relinked" }).ok).toBe(true);
      }
      const tx = recoverable(state)!;
      const preview = runR(["--recover"]);
      expect(preview.status).toBe(3);
      anchorFirst(preview.stderr);
      const line = preview.stderr.split("\n").find((l) => l.includes("--accept-discard="))!;
      const copied = /bun ravi-bootstrap\.js --recover --execute --accept-discard=([a-f0-9]{32})/.exec(line)!;
      expect(copied[1]).toBe(approvalToken(tx));
      expect(preview.stderr).not.toMatch(/--accept-discard(?!=)/);
      // The copied line passes the approval check (it then stops at the unreadable stand-in PM2).
      const accepted = runR(["--recover", "--execute", `--accept-discard=${copied[1]}`]);
      anchorFirst(accepted.stderr);
      expect(accepted.stderr).not.toContain("esta aprovação não corresponde");
      const bare = runR(["--recover", "--execute", "--accept-discard"]);
      expect(bare.status).toBe(1);
      expect(bare.stderr).toContain("esta aprovação não corresponde");
      expect(recoverable(state)?.nonce).toBe(tx.nonce);
    });
  }

  // V8: R's --recover --execute with this user's PM2 daemon NOT running. A stand-in `pm2` records every call and answers
  // like a freshly started, empty daemon would ("[]"): without the guard, R would read it and decide on an empty list.
  function stateBytes(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const path = join(d, name);
        const info = lstatSync(path);
        if (info.isDirectory()) walk(path);
        else out[path] = `${info.mode}:${info.isSymbolicLink() ? readlinkSync(path) : digest(readFileSync(path))}`;
      }
    };
    walk(dir);
    return out;
  }
  for (const variant of ["PATH repair pending", "ordinary interruption"] as const) {
    it(`V8 (${variant}): with no PM2 daemon, --recover --execute reads no PM2, decides nothing and changes nothing`, async () => {
      if (variant === "PATH repair pending") await pathFailedHop();
      else await legacyReturn({ snapshot: true, noReturn: true });
      writeFileSync(join(state, ".env"), "NATS_URL=nats://127.0.0.1:14999\n");
      const bin = join(root, "v8-bin");
      mkdirSync(bin, { recursive: true });
      const calls = join(root, "v8-pm2-calls");
      writeFileSync(join(bin, "pm2"), `#!/bin/sh\necho "$*" >> ${calls}\necho '[]'\n`, { mode: 0o755 });
      const pm2Home = join(root, "v8-pm2-home"); // no pm2.pid: no daemon
      mkdirSync(pm2Home, { recursive: true });
      const before = stateBytes(state);
      const r = spawnSync(
        process.execPath,
        [join(process.cwd(), "scripts/bootstrap-github-release.ts"), "--recover", "--execute"],
        {
          env: {
            PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            HOME: root,
            RAVI_STATE_DIR: state,
            PM2_HOME: pm2Home,
          },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("não consegui confirmar");
      expect(r.stderr).toContain("Nada foi mudado");
      expect(existsSync(calls)).toBe(false); // PM2 was never called
      expect(stateBytes(state)).toEqual(before); // journal and state byte for byte
    });
  }

  it("B8: every save is checked against the roles the hop began with, not only against PM2's live list", async () => {
    const f = await legacyReturn({ snapshot: true, noReturn: true, topologyLocal: true });
    expect(pending(state)?.topology).toEqual({ runner: true, broker: "local" });
    const dump = join(root, "dump.pm2");
    const nats = f.processes.find((p) => p.name === "ravi-nats")!;
    const natsSaved = { name: "ravi-nats", pm_exec_path: nats.execPath, args: [], exec_interpreter: "none" };
    // The broker gone from BOTH lists: caught.
    writeFileSync(dump, JSON.stringify([]));
    expect(() => checkSavedTopology(state, [], false, dump)).toThrow("the local broker is not running");
    // The broker offline: caught.
    expect(() => checkSavedTopology(state, [{ ...nats, status: "stopped" }], false, dump)).toThrow("not running");
    // Running but not saved: caught.
    expect(() => checkSavedTopology(state, [nats], false, dump)).toThrow("did not persist the broker");
    writeFileSync(dump, JSON.stringify([natsSaved]));
    expect(() => checkSavedTopology(state, [nats], false, dump)).not.toThrow();
    // Ravi expected: the daemon, AND the runner the hop began with.
    expect(() => checkSavedTopology(state, [nats], true, dump)).toThrow("did not persist the daemon");
    writeFileSync(dump, JSON.stringify([natsSaved, { name: "ravi" }]));
    expect(() => checkSavedTopology(state, [nats], true, dump)).toThrow("did not persist the channel runner");
    writeFileSync(dump, JSON.stringify([natsSaved, { name: "ravi" }, { name: "ravi-channels", autorestart: false }]));
    expect(() => checkSavedTopology(state, [nats], true, dump)).toThrow("did not persist the channel runner");
    writeFileSync(dump, JSON.stringify([natsSaved, { name: "ravi" }, { name: "ravi-channels" }]));
    expect(() => checkSavedTopology(state, [nats], true, dump)).not.toThrow();
  });

  it("B8: B's saved registration must restart by itself", async () => {
    await store.stage(next.sha256, github);
    const b = store.local(next.sha256);
    const live = [boot(b.cwd, next.version, 22)];
    const dump = join(root, "dump.pm2");
    writeFileSync(dump, JSON.stringify(saved(live)));
    expect(() => checkSavedProcesses(state, live, "/fixture/bun", dump)).not.toThrow();
    writeFileSync(dump, JSON.stringify(saved(live).map((item) => ({ ...item, autorestart: false }))));
    expect(() => checkSavedProcesses(state, live, "/fixture/bun", dump)).toThrow(
      "PM2 did not persist the selected runtime",
    );
  });

  it("N14: a legacy return closes only from its proven end (restored), never from saved", async () => {
    await legacyReturn({ snapshot: true, noReturn: true });
    advance(state, "saved");
    expect(currentId(state)).toBeNull();
    expect(pending(state)?.pair.active).toBeNull();
    expect(() => finish(state, pending(state)!.pair.from)).toThrow("unconfirmed transaction");
    expect(() => finish(state, null)).toThrow("unconfirmed transaction");
    // Even the legacy caller cannot close it from saved: nothing proved A came back.
    expect(() => finish(state, null, undefined, true)).toThrow("unconfirmed transaction");
    expect(pending(state)?.phase).toBe("saved");
  });

  it("binds a fresh preboot denial to the exact global predecessor while stopping", async () => {
    const f = await legacyReturn({ noReturn: true });
    f.processes.splice(1);
    const path = pending(state)!.globalBundle!;
    expect(path).toBe(join(root, "global/node_modules/ravi.bot/dist/bundle/index.js"));
    const entry: Pm2Process = {
      name: "ravi",
      pid: 89,
      pm_id: 5,
      startedAt: Date.now() - 25,
      createdAt: Date.now() - 30,
      cwd: dirname(dirname(dirname(path))),
      execPath: path,
      args: ["daemon", "run"],
      status: "online",
      memory: 0,
      cpu: 0,
    };
    const obs = observeRuntimeBoot({ bundlePath: path, runningVersion: main.version, envFile: join(state, ".env") });
    expect(() => guardedEntry(state, obs, entry.pid, () => entry, ReleaseStore.recovery(state))).toThrow(
      "blocked by state transaction",
    );
    f.processes.push({ ...entry, startedAt: entry.startedAt! + 1 });
    await expect(f.recover()).rejects.toThrow("unrecognized recovery process");
    f.processes[1] = entry;
    const result = await f.recover();
    expect(result.ok ? true : result.message).toBe(true);
    expect(f.commands.find((c) => c.startsWith("pm2 delete"))).toBe("pm2 delete 5");
  });

  for (const lateWrite of [false, true])
    it(`B11: without room for the copy-back the return refuses with ZERO deletes (${lateWrite ? "B writes late" : "no copy planned"})`, async () => {
      const f = await legacyReturn({ snapshot: true, noRoom: true, lateWrite });
      expect(f.outcome.ok).toBe(false);
      expect(f.outcome.ok ? "" : f.outcome.message).toContain("needs more room");
      expect(f.commands.filter((c) => c.startsWith("pm2 delete"))).toEqual([]);
      expect(f.commands.some((c) => c.includes("daemon start"))).toBe(false);
    });

  it("B12: the returned A must hold this state's stores, proven on its new PID", async () => {
    const f = await legacyReturn({ aOtherStores: true });
    expect(f.outcome.ok).toBe(false);
    expect(f.outcome.ok ? "" : f.outcome.message).toContain("does not hold this state's stores");
    expect(pending(state)).not.toBeNull();
  });

  it("B12: a first-hop return is never confirmed on a window below the floor, even when asked for 0", async () => {
    const f = await legacyReturn({ floor: true });
    expect(f.outcome.ok ? true : f.outcome.message).toBe(true);
    expect(f.waited()).toBeGreaterThanOrEqual(10_000);
  });

  it("B12: slow PM2 reads never shorten the window: it lasts its real duration, with samples to the end", async () => {
    const f = await legacyReturn({ floor: true, slowReadMs: 2_600 });
    expect(f.outcome.ok ? true : f.outcome.message).toBe(true);
    // The window itself (from its first wait) really lasts the floor despite 2.6 s reads, sampled along it.
    expect(f.window().length).toBeGreaterThanOrEqual(10_000);
    expect(f.window().reads).toBeGreaterThanOrEqual(2);
  });

  it("B12: an A without storeHash is proven by its open stores on its new PID", async () => {
    const right = await legacyReturn({ aNoStoreHash: true, aBindingRight: true });
    expect(right.outcome.ok ? true : right.outcome.message).toBe(true);
  });

  it("B12: an A without storeHash whose open stores differ is refused", async () => {
    const wrong = await legacyReturn({ aNoStoreHash: true, aBindingRight: false });
    expect(wrong.outcome.ok).toBe(false);
    expect(wrong.outcome.ok ? "" : wrong.outcome.message).toContain("does not hold this state's stores");
  });

  it("V5: after A was being started, A's own registration stopped by PM2 (pid 0) is reconciled, and A comes back", async () => {
    const f = await legacyReturn({ snapshot: true, verifySaveFails: true });
    expect(pending(state)?.aStart).toBe(true);
    const index = f.processes.findIndex((p) => p.name === "ravi" && p.pid === 33);
    f.processes[index] = { ...f.processes[index]!, pid: 0, status: "stopped" };
    rmSync(join(state, "runtime-processes/ravi.json"), { force: true });
    const deletes = f.commands.filter((c) => c.startsWith("pm2 delete")).length;
    const again = await f.recover();
    expect(again.ok ? true : again.message).toBe(true);
    // Nothing removed or restored again; A started once more.
    expect(f.commands.filter((c) => c.startsWith("pm2 delete")).length).toBe(deletes);
    expect(f.processes.some((p) => p.name === "ravi" && p.pid === 33 && p.status === "online")).toBe(true);
  });

  it("B10: a B registration with no PID and no receipt is proof enough, from PM2, that B runs nothing", async () => {
    const f = await legacyReturn({ zeroB: true, noReturn: true, snapshot: true });
    const again = await f.recover();
    expect(again.ok ? true : again.message).toBe(true);
    expect(aUp(f.processes)).toBe(true);
  });
});

describe("distribution trust and prerequisites", () => {
  it("verifies the public RFC 8032 vector, denies forgery, stale epoch and expiry", () => {
    const key = "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c";
    const signature =
      "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da" +
      "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00";
    verifySignature(key, Buffer.from("72", "hex"), signature);
    const catalog = { ...store.policy, epoch: 2, expiresAt: 100 };
    const payload = JSON.stringify(catalog);
    const anchor = { publicKey: key, epoch: 2, catalogSha256: digest(Buffer.from(payload)) };
    expect(() => authenticateCatalog(anchor, { payload, signature }, hostPlatform(), 20)).toThrow("signature invalid");
    expect(() => authenticateCatalog(anchor, { payload: payload + " ", signature }, hostPlatform())).toThrow(
      "not pinned",
    );
    expect(() => checkCatalog({ ...anchor, epoch: 3 }, catalog, hostPlatform(), 50)).toThrow("epoch mismatch");
    expect(() => checkCatalog(anchor, catalog, hostPlatform(), 100)).toThrow("expired");
    expect(channelFor("main")).toBe("latest");
    expect(channelFor("dev")).toBe("next");
    expect(() => channelFor("unknown")).toThrow("unrecognized build branch");
    expect(() => verifyMatrix(root, "main", next.commit, main.version, () => store.policy)).toThrow(
      main.platform === "darwin-arm64" ? "unexpected matrix head" : "invalid release authorization",
    );
  });

  it("requires bridges, native executables, and correctly resolved aliases from bun.lock", () => {
    expect(EXTERNALS).toContain(ALIAS_HOLDER);
    const lock = readFileSync(join(import.meta.dir, "../../../bun.lock"), "utf8");
    let sequence = 1;
    const invalid = (mutate: (dir: string) => void, reason: string) => {
      const version = "3.261202." + sequence++;
      expect(() => fixture("latest", version, mutate)).toThrow(reason);
    };
    for (const [alias, real, range, version] of aliases) {
      expect(lock).toContain(JSON.stringify(alias) + ': "npm:' + real + "@" + range + '"');
      for (const [name, v] of [
        [alias, version],
        [real, "0.1.0"],
      ]) {
        invalid(
          (dir) =>
            writeFileSync(join(dir, "node_modules", alias, "package.json"), JSON.stringify({ name, version: v })),
          "dependency identity or range mismatch " + alias,
        );
      }
    }
    for (const file of ["bridge-stdio.js", "bridge-hook.js", "app-script-runner.js", "codex-hook.js"]) {
      invalid((dir) => rmSync(join(dir, "dist/bundle", file)), "missing or unusable dist/bundle/" + file);
    }
    invalid(
      (dir) => rmSync(join(dir, "node_modules/undici8"), { recursive: true }),
      "missing production dependency undici8",
    );
    invalid((dir) => writeFileSync(join(dir, "bin/ravi"), "inert text"), "offline launcher missing");
    invalid(
      (dir) =>
        writeFileSync(join(dir, "bin/ravi"), "#!/usr/bin/env bash\n# --no-install dist/bundle/index.js\nexit 1\n"),
      "offline launcher missing",
    );
    const [os, cpu] = hostPlatform().split("-");
    invalid(
      (dir) =>
        writeFileSync(
          join(dir, "dist/sidecars/whatsapp", os + "-" + (cpu === "x64" ? "amd64" : cpu), "ravi-whatsapp-sidecar"),
          "text",
        ),
      "invalid sidecar platform",
    );
  });

  it("blocks redirect before a second request and prunes only proven abandoned staging", async () => {
    let calls = 0;
    await expect(
      store.stage(main.sha256, async () => {
        calls++;
        return Response.redirect("https://example.invalid/stolen");
      }),
    ).rejects.toThrow("untrusted download host");
    expect(calls).toBe(1);
    const releases = join(store.base, "releases");
    for (const name of [".stage-10-aaaaaa", ".stage-11-bbbbbb", ".stage-12-cccccc"]) mkdirSync(join(releases, name));
    pruneAbandonedStages(releases, (pid) => {
      if (pid === 11) return true;
      throw Object.assign(new Error("probe"), { code: pid === 10 ? "ESRCH" : "EPERM" });
    });
    expect(readdirSync(releases).sort()).toEqual([".stage-11-bbbbbb", ".stage-12-cccccc"]);
  });

  it("allows only explicitly empty CLI-only state without PM2, and a second update before setup", async () => {
    const pristine = new ReleaseStore(join(root, ".ravi"), store.policy);
    const a = await pristine.stage(main.sha256, github);
    const b = await pristine.stage(next.sha256, github);
    const unreadable = () => {
      throw new Error("PM2 timed out");
    };
    const read = () => installationProcesses(pristine, true, false, unreadable, root, { HOME: root });
    expect(() => installationProcesses(pristine, false, false, unreadable, root, { HOME: root })).toThrow(
      "indeterminate",
    );
    expect(() => installationProcesses(pristine, true, true, unreadable, root, { HOME: root })).toThrow(
      "PM2 timed out",
    );
    activateFresh(pristine, main.sha256, read, (path) => path === a.bundlePath);
    activateFresh(pristine, next.sha256, read, (path) => path === b.bundlePath, main.sha256);
    expect(pristine.current()).toEqual(next);
    mkdirSync(join(root, ".pm2"));
    expect(read).toThrow("indeterminate");
    expect(() =>
      activateFresh(
        pristine,
        main.sha256,
        () => [{ name: "ravi", status: "stopped" } as Pm2Process],
        () => true,
        next.sha256,
      ),
    ).toThrow("managed installation");
    expect(pristine.current()).toEqual(next);
  });

  it("does not dispatch a legacy update and selects only the verified setup daemon despite conflicting routing", async () => {
    const a = await store.stage(main.sha256, github);
    const b = await store.stage(next.sha256, github);
    const args = bootstrapArgs(a.bundlePath, main.sha256, "--stable", "managed");
    expect(args).not.toContain("update");
    expect(args[3]).toBe(a.bundlePath);
    activateFresh(
      store,
      main.sha256,
      () => [],
      () => true,
    );
    const obs = observeRuntimeBoot({
      bundlePath: a.bundlePath,
      runningVersion: main.version,
      envFile: join(state, ".env"),
    });
    const setup = setupDaemonArgs(store, a.bundlePath, obs);
    expect(setup.args.slice(-3)).toEqual([a.bundlePath, "daemon", "start"]);
    const env = launchEnv(a, state, "/fixture/bun", {
      RAVI_DAEMON_CMD: "other",
      RAVI_REPO: root,
      RAVI_BUNDLE: b.bundlePath,
      RAVI_DAEMON_CWD: b.cwd,
      PATH: b.cwd,
      BUN_OPTIONS: "other",
    });
    expect(env.RAVI_BUNDLE).toBe(a.bundlePath);
    expect(env.RAVI_DAEMON_CWD).toBe(a.cwd);
    expect(env.RAVI_DAEMON_CMD).toBeUndefined();
    expect(env.RAVI_REPO).toBeUndefined();
    expect(env.BUN_OPTIONS).toBeUndefined();
    expect(() => setupDaemonArgs(store, b.bundlePath, obs)).toThrow("CLI boot");
    writeFileSync(join(state, ".env"), "RAVI_DAEMON_CMD=other");
    expect(() => setupDaemonArgs(store, a.bundlePath, obs)).toThrow("overrides release routing");
  });

  it("does not record readiness before consumption or retain it after a runner failure", () => {
    const status = {
      running: true,
      outbound: { enabled: true, consuming: false, infrastructureReady: true },
      adapters: [{ status: "starting" }],
    };
    let fail = false;
    const seen: boolean[] = [];
    const poll = monitorRunner(
      () => {
        if (fail) throw new Error("disconnected");
        return status;
      },
      (value) => seen.push(value),
    );
    poll();
    status.outbound.consuming = true;
    poll();
    status.adapters[0].status = "connected";
    poll();
    status.adapters[0].status = "failed";
    poll();
    fail = true;
    poll();
    expect(seen).toEqual([false, false, true, false, false]);
    expect(recentReady({ runnerReady: true, readyAt: 1000 }, 5999)).toBe(true);
    expect(recentReady({ runnerReady: true, readyAt: 1000 }, 6000)).toBe(false);
  });
});

function sqliteRows(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
    return db.query("SELECT v FROM t ORDER BY rowid").values();
  } finally {
    db.close();
  }
}

async function interrupt(
  from: Channel,
  phase: "stopping" | "switching" | "saved" | "promoting" | "committed" | "finished",
  migration = false,
  runner = false,
) {
  const [a, b] = from === "latest" ? [main, next] : [next, main];
  const old = await store.stage(a.sha256, github);
  const target = await store.stage(b.sha256, github);
  const prior = migration ? join(root, "global/node_modules/ravi.bot") : old.cwd;
  if (migration) cpSync(old.cwd, prior, { recursive: true });
  else store.activate(a.sha256, null, () => true);
  const daemon = boot(prior, a.version, 11);
  const previous = [daemon];
  if (runner) previous.push(boot(prior, a.version, 12, "ravi-channels"));
  if (migration)
    expect(planTransition(store, a.sha256, previous).distribution).toEqual({
      active: null,
      from: a.sha256,
      to: a.sha256,
    });
  const plan = planTransition(store, b.sha256, previous);
  const processes: Pm2Process[] = [];
  const db = join(state, "ravi.db");
  const sql = new Database(db, { create: true });
  sql.run("PRAGMA journal_mode=WAL");
  sql.run("PRAGMA wal_autocheckpoint=0");
  sql.run("CREATE TABLE t(v TEXT)");
  sql.run("INSERT INTO t VALUES ('A')");
  const env = { HOME: root, RAVI_STATE_DIR: state };
  const stores = updateStorePaths(state, env);
  const input = {
    stateDir: state,
    stores,
    method: "copy" as const,
    previousRelease: a.version,
    targetRelease: b.version,
    distribution: plan.distribution,
  };
  const retained = takeUpdateSnapshot(input);
  begin(
    state,
    plan.distribution,
    previous.map((p) => ({ name: p.name, pid: p.pid, status: p.status, createdAt: p.createdAt ?? null })),
    previous,
  );
  if (phase === "stopping") {
    if (runner) processes.push(daemon);
  } else {
    const snapshot = takeUpdateSnapshot(input);
    expect(snapshot.files.map((f) => f.name)).toContain("0-ravi.db-wal");
    expect(existsSync(join(updateSnapshotsDir(state), retained.id, "manifest.json"))).toBe(true);
    expect(
      planUpdateSnapshot({ stateDir: state, stores, retainPrevious: true, reflink: () => false }).reclaimableBytes,
    ).toBe(0);
    advance(state, "switching", snapshot);
    sql.run("INSERT INTO t VALUES ('B')");
    processes.push(boot(target.cwd, b.version, 22));
    if (phase !== "switching") advance(state, "saved");
    if (phase === "promoting" || phase === "committed" || phase === "finished") advance(state, "promoting");
    if (phase === "committed" || phase === "finished") {
      store.activate(b.sha256, migration ? null : a.sha256, () => true);
      // Simulate a completed update followed by a separate operator rollback.
      finish(
        state,
        b.sha256,
        processes.map((p) => ({ name: p.name, pid: p.pid, status: p.status, createdAt: p.createdAt ?? null })),
      );
      if (phase !== "finished")
        begin(
          state,
          plan.distribution,
          processes.map((p) => ({ name: p.name, pid: p.pid, status: p.status, createdAt: p.createdAt ?? null })),
          processes,
          snapshot,
        );
    }
  }
  sql.close();
  if (phase !== "finished") expect(() => requireIdle(state)).toThrow("interrupted update");
  const commands: string[] = [];
  let now = 0;
  let pid = 50;
  let allow = true;
  let revokeAt = "";
  let paused = false;
  const policy = () => ({
    ...store.policy,
    heads: paused ? { [b.channel]: b.version } : store.policy.heads,
    releases: allow ? [a, b] : [b],
  });
  let offline = new ReleaseStore(state, undefined, policy);
  const deps = {
    dumpPath: join(root, "dump.pm2"),
    getProcesses: () => processes,
    pidAlive: () => false,
    legacyServices: () => [],
    settleLeftovers: () => "none" as const,
    schemaPhase: () => "ready" as const,
    stabilityWindowMs: 3000,
    startTimeoutMs: 1000,
    bunPath: "/fixture/bun",
    env,
    log: () => {},
    now: () => now,
    wait: async (ms: number) => {
      now += ms;
      if (revokeAt === "health") allow = false;
    },
    run: async (bin: string, args: string[]) => {
      commands.push([bin, ...args].join(" "));
      if (bin === "pm2" && args[0] === "delete") {
        const i = processes.findIndex((p) => String(p.pm_id) === args[1]);
        if (i === -1) throw new Error("unrecognized deletion");
        processes.splice(i, 1);
        if (revokeAt === "stop") allow = false;
      } else if (bin === "/fixture/bun" && args[3] === old.bundlePath && args[5] === "start") {
        processes.push(boot(old.cwd, a.version, pid++, args[4] === "daemon" ? "ravi" : "ravi-channels"));
      } else if (bin !== "pm2" || args[0] !== "save") throw new Error("unexpected process");
      if (args[0] === "save") writeFileSync(join(root, "dump.pm2"), JSON.stringify(saved(processes)));
      if (args[0] === "save" && processes.length > 0 && revokeAt === "save") allow = false;
      return { success: true, output: "" };
    },
  };
  return {
    a,
    b,
    old,
    target,
    processes,
    db,
    env,
    commands,
    offline,
    deps,
    removeCandidate: () => {
      offline = new ReleaseStore(state, { ...store.policy, heads: {}, releases: [a] });
    },
    now: () => now,
    pause: () => {
      paused = true;
    },
    revoke: (at: string) => {
      revokeAt = at;
      allow = at !== "preview";
    },
    recover: () => recoverInterrupted(offline, recoverable(state)!, deps),
  };
}

describe("interrupted transactions with real SQLite, WAL and file locks, simulated PM2 and clock", () => {
  for (const from of ["latest", "next"] as const) {
    for (const phase of ["stopping", "switching", "saved", "promoting", "committed"] as const) {
      it("restores " + from + " after " + phase + " even when its update channel is paused", async () => {
        const f = await interrupt(from, phase);
        f.pause();
        expect(currentId(state)).toBe(phase === "committed" ? f.b.sha256 : f.a.sha256);
        const outcome = await f.recover();
        expect(outcome.ok ? "ok" : outcome.message).toBe("ok");
        expect(f.now()).toBeGreaterThanOrEqual(3000);
        expect(pending(state)).toBeNull();
        expect(f.offline.current()).toEqual(f.a);
        expect(sqliteRows(f.db)).toEqual([["A"]]);
        if (outcome.ok && outcome.candidateDir)
          expect(sqliteRows(join(outcome.candidateDir, "0-ravi.db"))).toEqual([["A"], ["B"]]);
        expect(f.commands.some((c) => c.includes("install -g") || c.includes("npm"))).toBe(false);
        // Two releases: manifest, .bin.gz (absent in the fixtures) and .bin each.
        expect(fetches).toHaveLength(6);
      });
    }
  }

  it("B13: a global install of a catalog release is refused before any transaction (no migrated predecessor)", async () => {
    // The fixture version (3.261201.1) is inside the legacy range, so the refusal is the catalog collision.
    await expect(interrupt("latest", "saved", true)).rejects.toThrow(
      "legacy install version collides with a catalog release",
    );
    expect(pending(state)).toBeNull();
  });
  it("recovers a partial stop where the runner was removed but A is still online", async () => {
    const f = await interrupt("next", "stopping", false, true);
    const outcome = await f.recover();
    expect(outcome.ok ? true : outcome.message).toBe(true);
    expect(f.processes.map((p) => p.name)).toEqual(["ravi", "ravi-channels"]);
    expect(f.offline.current()).toEqual(f.a);
  });

  for (const at of ["preview", "stop", "save", "health"]) {
    it("preserves the recovery record on revocation at " + at, async () => {
      const f = await interrupt("latest", "committed");
      f.revoke(at);
      if (at === "preview") {
        await expect(f.recover()).rejects.toThrow("authorization revoked");
        expect(f.commands).toHaveLength(0);
      } else {
        const result = await f.recover();
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.message).toContain("authorization revoked");
      }
      expect(currentId(state)).toBe(f.b.sha256);
      expect(pending(state)?.phase).toBe(at === "preview" || at === "stop" ? "rollback" : "restored");
      expect(() => requireIdle(state)).toThrow("interrupted update");
      f.revoke("");
      const retry = await f.recover();
      expect(retry.ok ? true : retry.message).toBe(true);
      expect(f.offline.current()).toEqual(f.a);
      expect(sqliteRows(f.db)).toEqual([["A"]]);
    });
  }

  it("refuses unrecognized PM2, equal-length WAL damage and an interrupted file move without touching PM2", async () => {
    const f = await interrupt("latest", "saved");
    const plan = recoveryPlan(store, f.processes, f.env);
    const manifest = plan.snapshot!;
    expect(() => recoveryPlan(store, [{ ...f.processes[0], pid: 999 }], f.env)).toThrow(
      "unrecognized recovery process",
    );
    const directory = join(updateSnapshotsDir(state), manifest.id);
    const wal = join(directory, "files/0-ravi.db-wal");
    const original = readFileSync(wal);
    const changed = Buffer.from(original);
    changed[0] ^= 1;
    writeFileSync(wal, changed);
    expect(updateSnapshotUnusable(state, manifest)).toContain("digest mismatch");
    await expect(f.recover()).rejects.toThrow("snapshot files damaged");
    writeFileSync(wal, original);
    writeFileSync(join(directory, "restore.json"), JSON.stringify({ phase: "moving" }));
    await expect(f.recover()).rejects.toThrow("restore interrupted during file moves");
    expect(f.commands).toHaveLength(0);
    expect(currentId(state)).toBe(f.a.sha256);
  });
});

describe("root override resolution and recovery boundaries", () => {
  it("uses the exact root override for glob -> minimatch without accepting unrelated resolutions", () => {
    const lock = readFileSync(join(import.meta.dir, "../../../bun.lock"), "utf8");
    const overrides = JSON.parse(readFileSync(join(import.meta.dir, "../../../package.json"), "utf8")).overrides;
    expect(overrides.minimatch).toBe("9.0.9");
    expect(lock).toContain('"minimatch": "^10.2.2"');
    expect(lock).toContain('"minimatch": ["minimatch@9.0.9"');
    let count = 0;
    const test = (resolved: string, override?: string) =>
      fixture("next", "3.261203." + ++count, (dir) => {
        const path = join(dir, "package.json");
        const pkg = JSON.parse(readFileSync(path, "utf8"));
        pkg.dependencies.glob = "^13.0.6";
        if (override) pkg.overrides = { minimatch: override };
        writeFileSync(path, JSON.stringify(pkg));
        for (const dep of [
          { name: "glob", version: "13.0.6", dependencies: { minimatch: "^10.2.2" } },
          { name: "minimatch", version: resolved },
        ]) {
          const sub = join(dir, "node_modules", dep.name);
          mkdirSync(sub);
          writeFileSync(join(sub, "package.json"), JSON.stringify(dep));
          writeFileSync(join(sub, "index.js"), "export default {};");
        }
      });
    expect(test("9.0.9", overrides.minimatch).channel).toBe("next");
    expect(() => test("10.2.2", "9.0.9")).toThrow("range mismatch minimatch");
    expect(() => test("9.0.8", "9.0.9")).toThrow("range mismatch minimatch");
    expect(() => test("9.0.9")).toThrow("range mismatch minimatch");
    expect(() => test("9.0.9", "*")).toThrow("invalid version override");
  });

  it("a global install of an eligible legacy version is the local record, and the same version pinned in the catalog is refused (B13)", async () => {
    await store.stage(main.sha256, github);
    const prior = join(root, "legacy/node_modules/ravi.bot");
    cpSync(join(root, main.version), prior, { recursive: true });
    const processes = [boot(prior, main.version, 20)];
    // Pinned in the catalog AND listed as an eligible legacy version: ambiguous, refused before anything stops.
    expect(() => predecessor(store, processes, [main.version])).toThrow("collides with a catalog release");
    // Not pinned: the local legacy record, decided by the installation, never by the catalog.
    const unpinned = new ReleaseStore(state, { ...store.policy, releases: [next] });
    const running = predecessor(unpinned, processes, [main.version]);
    expect(running.legacy?.kind).toBe("ravi.legacy-global.v1");
    expect(running.legacy?.root).toEndWith("legacy/node_modules/ravi.bot");
    // A legacy version outside the eligible list is refused (narrow eligibility).
    expect(() => predecessor(unpinned, processes, ["3.261213.13"])).toThrow("not eligible");
  });

  it("requires a fresh, matching live health reply for a legacy global runner", async () => {
    await store.stage(main.sha256, github);
    await store.stage(next.sha256, github);
    const prior = join(root, "legacy/node_modules/ravi.bot");
    cpSync(join(root, main.version), prior, { recursive: true });
    const processes = [boot(prior, main.version, 20), boot(prior, main.version, 21, "ravi-channels")];
    const path = join(state, "runtime-processes/ravi-channels.json");
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    delete receipt.readyAt;
    delete receipt.runnerReady;
    writeFileSync(path, JSON.stringify(receipt));
    // An eligible legacy version, not pinned in the catalog (B13): the local record path.
    const unpinned = new ReleaseStore(state, { ...store.policy, releases: [next] });
    expect(planTransition(unpinned, next.sha256, processes, [main.version]).channelsOnline).toBe(true);
    const sample = {
      pid: 21,
      startedAt: receipt.startedAt,
      observedAt: receipt.startedAt + 10,
      running: true,
      adapters: [],
      outbound: { enabled: true, consuming: true, infrastructureReady: true },
    };
    expect(await legacyRunnerEvidence(state, processes, async () => ({ reachable: true, snapshot: sample }))).toEqual({
      pid: 21,
      startedAt: receipt.startedAt,
    });
    for (const bad of [{ pid: 22 }, { running: false }, { observedAt: 1 }, { startedAt: 1 }]) {
      await expect(
        legacyRunnerEvidence(state, processes, async () => ({
          reachable: true,
          snapshot: { ...sample, ...bad },
        })),
      ).rejects.toThrow("legacy runner health not proven");
    }
    // A runner the return just started answers only after it subscribes: the wait is bounded,
    // and the evidence required at the end is the same.
    let clock = 0;
    let calls = 0;
    const later = async () => (++calls < 3 ? { reachable: false } : { reachable: true, snapshot: sample });
    const timed = { now: () => clock, wait: async (ms: number) => void (clock += ms), timeoutMs: 10_000 };
    expect(await settledLegacyRunnerEvidence(state, () => processes, { ...timed, probe: later })).toEqual({
      pid: 21,
      startedAt: receipt.startedAt,
    });
    expect(calls).toBe(3);
    clock = 0;
    await expect(
      settledLegacyRunnerEvidence(state, () => processes, { ...timed, probe: async () => ({ reachable: false }) }),
    ).rejects.toThrow("legacy runner health not proven");
    expect(clock).toBeGreaterThanOrEqual(10_000);
  });

  it("can recover A when B is revoked and removed, without running any code from B", async () => {
    const f = await interrupt("next", "saved");
    f.removeCandidate();
    const result = await f.recover();
    expect(result.ok ? true : result.message).toBe(true);
    expect(f.commands.every((cmd) => !cmd.includes(f.target.bundlePath))).toBe(true);
    expect(sqliteRows(f.db)).toEqual([["A"]]);
    expect(currentId(state)).toBe(f.a.sha256);
  });

  for (const cut of [1, 2, 3, 0]) {
    it("resumes a verified restore before journal acknowledgement, cut " + cut, async () => {
      const f = await interrupt("latest", "committed");
      const plan = recoveryPlan(store, f.processes, f.env);
      f.processes.length = 0;
      let moves = 0;
      const restore = () =>
        restoreUpdateSnapshot({
          stateDir: state,
          manifest: plan.snapshot!,
          afterRename: () => {
            if (++moves === cut) throw new Error("fixture interruption");
          },
        });
      if (cut) expect(restore).toThrow("fixture interruption");
      else restore();
      expect(() => admitRelease(state, f.target.bundlePath, store)).toThrow("blocked by state transaction");
      expect(() => admitRelease(state, f.old.bundlePath, store)).toThrow("blocked by state transaction");
      const result = await f.recover();
      expect(result.ok ? true : result.message).toBe(true);
      expect(sqliteRows(f.db)).toEqual([["A"]]);
      expect(currentId(state)).toBe(f.a.sha256);
      admitRelease(state, f.old.bundlePath, store);
      expect(() => admitRelease(state, f.target.bundlePath, store)).toThrow("blocked by state transaction");
    });
  }

  for (const cut of [3, 0]) {
    it(
      "B23: a resume after the renames (cut " +
        cut +
        ") needs no room again: with 1 byte free it progresses and finishes",
      async () => {
        const f = await interrupt("latest", "committed");
        const plan = recoveryPlan(store, f.processes, f.env);
        const oneByte = (stateDir: string, manifest: UpdateSnapshotManifest) =>
          restoreSpaceShortfall(stateDir, manifest, undefined, () => 1);
        // Before any restore, the full copy is required: 1 byte is not enough.
        expect(oneByte(state, plan.snapshot!)).not.toBeNull();
        f.processes.length = 0;
        let moves = 0;
        const restore = () =>
          restoreUpdateSnapshot({
            stateDir: state,
            manifest: plan.snapshot!,
            afterRename: () => {
              if (++moves === cut) throw new Error("fixture interruption");
            },
          });
        if (cut) expect(restore).toThrow("fixture interruption");
        else restore();
        // Killed between the last rename (or restore.json `restored`) and the journal's ack: nothing left to copy.
        expect(oneByte(state, plan.snapshot!)).toBeNull();
        (f.deps as Record<string, unknown>).restoreSpaceShortfall = oneByte;
        const result = await f.recover();
        expect(result.ok ? true : result.message).toBe(true);
        expect(sqliteRows(f.db)).toEqual([["A"]]);
      },
    );
  }

  it("denies B at reboot while PM2 still points at B and the restored state is A", async () => {
    const f = await interrupt("latest", "committed");
    f.revoke("save");
    expect((await f.recover()).ok).toBe(false);
    expect(pending(state)?.phase).toBe("restored");
    expect(currentId(state)).toBe(f.b.sha256);
    expect(() => admitRelease(state, f.target.bundlePath, store)).toThrow("blocked by state transaction");
    admitRelease(state, f.old.bundlePath, store);
  });
});

describe("post-commit recovery without executing revoked B", () => {
  for (const from of ["latest", "next"] as const) {
    it("keeps the exact committed snapshot after removing B from " + from, async () => {
      const f = await interrupt(from, "finished");
      expect(pending(state)).toBeNull();
      expect(recoverable(state)?.pair.to).toBe(f.b.sha256);
      f.removeCandidate();
      const outcome = await f.recover();
      expect(outcome.ok ? true : outcome.message).toBe(true);
      expect(f.commands.every((cmd) => !cmd.includes(f.target.bundlePath))).toBe(true);
      expect(currentId(state)).toBe(f.a.sha256);
      expect(recoverable(state)).toBeNull();
      expect(sqliteRows(f.db)).toEqual([["A"]]);
    });
  }

  for (const stopped of [false, true]) {
    it(
      "requires exact denial evidence before deleting an unbooted PM2 registration, stopped = " + stopped,
      async () => {
        const f = await interrupt("next", "finished");
        const original = f.processes[0];
        rmSync(join(state, "runtime-processes/ravi.json"));
        f.removeCandidate();
        await expect(f.recover()).rejects.toThrow("unrecognized recovery process");
        // B18: on a MANAGED pair, a pid-0 errored registration without the denial evidence is not enough.
        f.processes[0] = { ...original, pid: 0, status: "errored" };
        await expect(f.recover()).rejects.toThrow("unrecognized recovery process");
        expect(f.commands).toHaveLength(0);
        f.processes[0] = original;
        const obs = observeRuntimeBoot({
          bundlePath: f.target.bundlePath,
          runningVersion: f.b.version,
          envFile: join(state, ".env"),
          now: original.startedAt! + 1,
        });
        expect(() => recordDenial(state, original, original.pid + 1, obs)).toThrow("unbound refusal");
        recordDenial(state, original, original.pid, obs);
        f.processes[0] = { ...original, startedAt: original.startedAt! + 1 };
        await expect(f.recover()).rejects.toThrow("unrecognized recovery process");
        f.processes[0] = { ...original, pm_id: original.pm_id + 1 };
        await expect(f.recover()).rejects.toThrow("unrecognized recovery process");
        expect(f.commands).toHaveLength(0);
        f.processes[0] = stopped ? { ...original, pid: 0, status: "errored" } : original;
        const result = await f.recover();
        expect(result.ok ? true : result.message).toBe(true);
        expect(f.commands.every((cmd) => !cmd.includes(f.target.bundlePath))).toBe(true);
        expect(sqliteRows(f.db)).toEqual([["A"]]);
      },
    );
  }
});

describe("abrupt fixture death and cold recovery", () => {
  for (const cut of ["copy", "rename"]) {
    it("recovers after a disposable child is killed during " + cut + " before any catch", async () => {
      const f = await interrupt("latest", "committed");
      f.processes.length = 0;
      const snapshot = recoveryPlan(store, [], f.env).snapshot!;
      const childHome = mkdtempSync(join(root, "child-home-"));
      const modulePath = join(import.meta.dir, "../../update-snapshot.ts");
      const script = `
        import { readUpdateSnapshot, restoreUpdateSnapshot, acquireStateStoreOwnership } from ${JSON.stringify(modulePath)};
        import { writeSync, writeFileSync } from "node:fs";
        const stateDir = process.env.RAVI_STATE_DIR;
        const manifest = readUpdateSnapshot(stateDir, ${JSON.stringify(snapshot.id)});
        const ownership = acquireStateStoreOwnership(stateDir, manifest.stores, 1000);
        function pause() {
          writeSync(1, Buffer.from("paused"));
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
          throw new Error("fixture timeout");
        }
        const hooks = ${JSON.stringify(cut)} === "copy" ?
          { copyStage: (_, path) => { writeFileSync(path, "short", { flag: "wx" }); pause(); } } :
          { afterRename: pause };
        restoreUpdateSnapshot({ stateDir, manifest, ...hooks });
      `;
      const child = spawn([process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", "-e", script], {
        cwd: childHome,
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        env: {
          HOME: childHome,
          PATH: childHome,
          TMPDIR: childHome,
          RAVI_STATE_DIR: state,
          PM2_HOME: join(childHome, "pm2"),
          BUN_INSTALL_CACHE_DIR: join(childHome, "cache"),
        },
      });
      try {
        const value = await child.stdout.getReader().read();
        expect(new TextDecoder().decode(value.value)).toBe("paused");
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
      const journal = JSON.parse(readFileSync(join(updateSnapshotsDir(state), snapshot.id, "restore.json"), "utf8"));
      expect(journal.phase).toBe(cut === "copy" ? "staging" : "moving");
      const result = await f.recover();
      expect(result.ok ? true : result.message).toBe(true);
      expect(sqliteRows(f.db)).toEqual([["A"]]);
    }, 25000);
  }

  for (const phase of ["stopping", "finished"] as const) {
    it("rebuilds the PM2 list with a new PID refused at the entry guard during " + phase, async () => {
      const f = await interrupt("latest", phase);
      const release = phase === "finished" ? f.target : f.old;
      const pid = 91;
      const registration = {
        name: "ravi",
        pm_id: 90,
        pid,
        status: "online",
        startedAt: Date.now() - 20,
        createdAt: Date.now() - 30,
        execPath: release.bundlePath,
        cwd: release.cwd,
        args: ["daemon", "run"],
        memory: 0,
        cpu: 0,
      };
      f.processes.splice(0, f.processes.length, registration);
      const onlyA = new ReleaseStore(state, { repository: REPOSITORY, heads: {}, releases: [f.a] });
      const obs = observeRuntimeBoot({
        bundlePath: release.bundlePath,
        runningVersion: release.version,
        envFile: join(state, ".env"),
      });
      expect(() => guardedEntry(state, obs, pid, () => registration, onlyA)).toThrow(
        phase === "finished" ? "not trusted" : "blocked by state transaction",
      );
      f.removeCandidate();
      rmSync(join(store.base, "releases", f.b.sha256), { recursive: true });
      const result = await f.recover();
      expect(result.ok ? true : result.message).toBe(true);
      expect(f.commands).toContain("pm2 delete 90");
      expect(currentId(state)).toBe(f.a.sha256);
      expect(sqliteRows(f.db)).toEqual([["A"]]);
    });
  }

  it("retains the A to B receipt when B to C is interrupted, then restores A despite B revocation", async () => {
    const f = await interrupt("latest", "finished");
    const ab = recoverable(state)!;
    expect(ab.previous[0].pid).toBe(22);
    const c = fixture("next", "3.261205.1");
    const all = new ReleaseStore(state, {
      repository: REPOSITORY,
      heads: { next: c.version },
      releases: [f.a, f.b, c],
    });
    await all.stage(c.sha256, async (url) =>
      url.endsWith(".bin.gz")
        ? new Response(null, { status: 404 })
        : new Response(read(c, url.endsWith(".json") ? ".json" : ".bin")),
    );
    const plan = planTransition(all, c.sha256, f.processes);
    begin(state, plan.distribution, ab.previous, f.processes);
    const snapshot = takeUpdateSnapshot({
      stateDir: state,
      stores: updateStorePaths(state, f.env),
      method: "copy",
      previousRelease: f.b.version,
      targetRelease: c.version,
      distribution: plan.distribution,
    });
    advance(state, "switching", snapshot);
    f.processes.splice(0, 1, boot(all.local(c.sha256).cwd, c.version, 31));
    advance(state, "saved");
    const outcome = await recoverInterrupted(all, pending(state)!, {
      ...f.deps,
      run: async (bin, args) => {
        if (bin === "pm2" && args[0] === "delete") f.processes.length = 0;
        if (args[0] === "save") writeFileSync(f.deps.dumpPath, JSON.stringify(saved(f.processes)));
        if (bin === "/fixture/bun" && args[3] === f.target.bundlePath)
          f.processes.push(boot(f.target.cwd, f.b.version, 32));
        return { success: true, output: "" };
      },
    });
    expect(outcome.ok ? true : outcome.message).toBe(true);
    expect(recoverable(state)).toEqual(ab);
    f.removeCandidate();
    const back = await f.recover();
    expect(back.ok ? true : back.message).toBe(true);
    expect(currentId(state)).toBe(f.a.sha256);
    expect(sqliteRows(f.db)).toEqual([["A"]]);
  });

  it("encodes schema 3 for the detached supervisor and records the exact recovery result", async () => {
    const f = await interrupt("next", "finished");
    const id = recoveryId(recoverable(state)!);
    const caller = { cwd: f.old.cwd, bundlePath: f.old.bundlePath, version: f.old.version };
    const invocation = buildManagedRuntimeRebindSupervisorInvocation(caller, f.processes, f.env, { recoveryId: id });
    const request = decodeManagedRuntimeRebindRequest(invocation.env[MANAGED_RUNTIME_REBIND_ENV]);
    expect(request.schemaVersion).toBe(3);
    expect(request.recoveryId).toBe(id);
    expect(invocation.args).toContain("--no-install");
    expect(invocation.args).not.toContain(f.target.bundlePath);
    const obs = observeRuntimeBoot({
      bundlePath: caller.bundlePath,
      runningVersion: caller.version,
      envFile: join(state, ".env"),
    });
    await expect(superviseRecovery(store, "0".repeat(64), caller, obs, f.deps)).rejects.toThrow(
      "stale recovery request",
    );
    expect(f.commands).toHaveLength(0);
    const result = await superviseRecovery(store, id, caller, obs, f.deps);
    expect(result.ok ? true : result.message).toBe(true);
    expect(readUpdateSupervisorResult(0, state)).toMatchObject({ recoveryId: id, outcome: "rolled-back" });
    expect(readUpdateSupervisorResult(0, state)?.snapshotAt).toMatch(/^\d{4}-/);
  });

  it("requires daemon ready, a healthy existing runner, and a matching saved PM2 dump for setup", async () => {
    const a = await store.stage(main.sha256, github);
    store.activate(main.sha256, null, () => true);
    const list = [
      boot(a.cwd, a.version, 81, "ravi", process.execPath),
      boot(a.cwd, a.version, 82, "ravi-channels", process.execPath),
    ];
    const dump = join(root, "pm2-fixture.json");
    const save = () => writeFileSync(dump, JSON.stringify(saved(list, process.execPath)));
    const confirm = (phase: string, persist = save) =>
      confirmSetup(
        store,
        main.sha256,
        () => list,
        persist,
        dump,
        () => phase,
      );
    expect(() => confirm("owned")).toThrow("setup runtime not ready");
    expect(() =>
      confirm("ready", () => {
        throw new Error("save failed");
      }),
    ).toThrow("save failed");
    expect(() => confirm("ready", () => writeFileSync(dump, "[]"))).toThrow("did not persist");
    for (const corruption of [
      { exec_interpreter: "other" },
      { RAVI_STATE_DIR: root },
      { RAVI_BUNDLE: "/wrong" },
      { RAVI_PM2_EXECUTABLE: "/wrong" },
      { node_args: ["wrong"] },
      { RAVI_DAEMON_CMD: "override" },
    ]) {
      expect(() =>
        confirm("ready", () => {
          const entries = saved(list, process.execPath);
          Object.assign(entries[0], corruption);
          writeFileSync(dump, JSON.stringify(entries));
        }),
      ).toThrow("did not persist");
    }
    confirm("ready");
    const path = join(state, "runtime-processes/ravi-channels.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), runnerReady: false }));
    expect(() => confirm("ready")).toThrow("runner readiness is unverified");
  });
});

describe("offline recovery boundaries", () => {
  for (const channel of ["latest", "next"] as const) {
    it("selects A independently of revoked and absent B from " + channel, async () => {
      const f = await interrupt(channel, "finished");
      const tx = recoverable(state)!;
      const probe = (_: string, args: string[]) => ({ status: 0, stdout: recoveryAnswer(args.at(-1)!) });
      requireRecoveryCapabilities(store, tx.pair, "/fixture/bun", probe);
      for (const [id, error] of [
        [tx.pair.from, "predecessor"],
        [tx.pair.to, "candidate"],
      ]) {
        expect(() =>
          requireRecoveryCapabilities(store, tx.pair, "/fixture/bun", (bin, args) =>
            args.at(-1) === id ? { status: 0, stdout: id } : probe(bin, args),
          ),
        ).toThrow(error + " lacks verified");
      }
      const onlyA = new ReleaseStore(state, { repository: REPOSITORY, heads: {}, releases: [f.a] });
      rmSync(join(store.base, "releases", f.b.sha256), { recursive: true });
      expect(() =>
        recoveryInvocation(onlyA, "/fixture/bun", true, () => ({ status: 1, stdout: recoveryAnswer(f.a.sha256) })),
      ).toThrow("predecessor cannot recover");
      expect(() =>
        recoveryInvocation(onlyA, "/fixture/bun", false, () => ({ status: 0, stdout: recoveryAnswer(f.b.sha256) })),
      ).toThrow("predecessor cannot recover");
      for (const execute of [false, true]) {
        const cmd = recoveryInvocation(onlyA, "/fixture/bun", execute, (bin, args) => {
          expect(args[3]).toBe(f.old.bundlePath);
          return probe(bin, args);
        });
        expect(cmd.args.slice(3)).toEqual([
          f.old.bundlePath,
          "update",
          "--rollback",
          ...(execute ? ["--execute"] : []),
        ]);
        expect(cmd.env.RAVI_BUNDLE).toBe(f.old.bundlePath);
      }
      expect(f.commands).toHaveLength(0);
      const caller = { cwd: f.old.cwd, bundlePath: f.old.bundlePath, version: f.old.version };
      const obs = observeRuntimeBoot({
        bundlePath: caller.bundlePath,
        runningVersion: caller.version,
        envFile: join(state, ".env"),
      });
      const result = await superviseRecovery(onlyA, recoveryId(tx), caller, obs, f.deps);
      expect(result.ok ? true : result.message).toBe(true);
      expect(currentId(state)).toBe(f.a.sha256);
      expect(f.commands.every((cmd) => !cmd.includes(f.target.bundlePath))).toBe(true);
    });
  }

  it("refuses a shell-only database, relative credentials, stale daemon and drift after preview", async () => {
    const f = await interrupt("latest", "saved");
    const external = join(root, "fixture.db");
    const env = { ...f.env, RAVI_CREDENTIALS_DB_PATH: external };
    const local = agreedStores(state, f.env);
    expect(() => agreedStores(state, env)).toThrow("CLI and daemon databases differ");
    expect(() => agreedStores(state, { ...f.env, RAVI_CREDENTIALS_DB_PATH: "relative" })).toThrow(
      "relative credentials",
    );
    expect(() => agreedStores(state, f.env, local, [f.db])).toThrow("snapshot databases differ");
    const receipt = join(state, "runtime-processes/ravi.json");
    const original = readFileSync(receipt, "utf8");
    const changed = JSON.parse(original);
    delete changed.storeHash;
    writeFileSync(receipt, JSON.stringify(changed));
    expect(() => planTransition(store, f.a.sha256, f.processes)).toThrow("daemon database ownership unproven");
    await expect(f.recover()).rejects.toThrow("unrecognized recovery process");
    writeFileSync(receipt, original);
    writeFileSync(join(state, ".env"), "RAVI_CREDENTIALS_DB_PATH=" + external);
    expect(agreedStores(state, env)).not.toBe(local);
    expect(() => recoveryPlan(store, f.processes, env)).toThrow("database binding changed");
    await expect(f.recover()).rejects.toThrow("CLI and daemon databases differ");
    expect(f.commands).toHaveLength(0);
    expect(existsSync(external)).toBe(false);
  });

  it("preserves the existing environment and requires known PM2 state", async () => {
    const file = join(state, ".env");
    writeFileSync(file, "RAVI_LOG_LEVEL=warn");
    const edit = async () => {
      writeFileSync(file, "RAVI_LOG_LEVEL=error");
    };
    await expect(
      prepareSetupEnvironment(() => {
        throw new Error("indeterminate PM2");
      }, edit),
    ).rejects.toThrow("indeterminate PM2");
    await prepareSetupEnvironment(() => [{ name: "ravi", status: "online" } as Pm2Process], edit);
    expect(readFileSync(file, "utf8")).toBe("RAVI_LOG_LEVEL=warn");
    await prepareSetupEnvironment(() => [], edit);
    expect(readFileSync(file, "utf8")).toBe("RAVI_LOG_LEVEL=error");
  });

  it("persists the whole removal identity before delete and refuses a reused PID", async () => {
    const f = await interrupt("next", "saved");
    const live = f.processes[0];
    const result = await recoverInterrupted(store, pending(state)!, {
      ...f.deps,
      run: async () => {
        throw new Error("cut before first deletion");
      },
    });
    expect(result.ok).toBe(false);
    expect(pending(state)).toMatchObject({
      phase: "rollback",
      removing: [
        {
          pid: live.pid,
          startedAt: live.startedAt,
          name: live.name,
          createdAt: live.createdAt,
          pmId: live.pm_id,
          bundle: f.target.bundlePath,
        },
      ],
    });
    f.processes[0] = { ...live, startedAt: live.startedAt! + 1 };
    await expect(f.recover()).rejects.toThrow("PID reused during removal");
    expect(f.commands).toHaveLength(0);
    f.processes.length = 0;
    const waited: number[] = [];
    const retry = await recoverInterrupted(store, pending(state)!, {
      ...f.deps,
      pidAlive: (pid) => {
        waited.push(pid);
        return false;
      },
    });
    expect(retry.ok ? true : retry.message).toBe(true);
    expect(waited).toContain(22);
    expect(waited).not.toContain(11);
  });

  it("retains pending when a daemon goes offline before promotion", async () => {
    const f = await interrupt("latest", "promoting");
    store.activate(f.b.sha256, f.a.sha256, () => true);
    expect(() => finish(state, f.b.sha256, [{ name: "ravi", status: "stopped", pid: 0, createdAt: null }])).toThrow(
      "incomplete live receipt",
    );
    expect(pending(state)?.phase).toBe("promoting");
    expect((await f.recover()).ok).toBe(true);
    expect(currentId(state)).toBe(f.a.sha256);
  });

  it("can remove an admitted but never ready B runner without crediting health", async () => {
    const f = await interrupt("latest", "switching", false, true);
    const runner = boot(f.target.cwd, f.b.version, 23, "ravi-channels");
    const file = join(state, "runtime-processes/ravi-channels.json");
    const receipt = JSON.parse(readFileSync(file, "utf8"));
    receipt.runnerReady = false;
    delete receipt.readyAt;
    writeFileSync(file, JSON.stringify(receipt));
    f.processes.push(runner);
    expect(recentReady(receipt)).toBe(false);
    await expect(legacyRunnerEvidence(state, f.processes)).rejects.toThrow("runner is not ready");
    const result = await f.recover();
    expect(result.ok ? true : result.message).toBe(true);
    expect(f.commands[0]).toBe("pm2 delete 23");
  });

  it("quarantines a partial exclusive copy even when the error was caught", async () => {
    const f = await interrupt("next", "committed");
    f.processes.length = 0;
    const manifest = recoveryPlan(store, [], f.env).snapshot!;
    expect(() =>
      restoreUpdateSnapshot({
        stateDir: state,
        manifest,
        copyStage: (_, to) => {
          writeFileSync(to, "partial", { flag: "wx" });
          throw new Error("injected copy failure");
        },
      }),
    ).toThrow("injected copy failure");
    expect(JSON.parse(readFileSync(join(updateSnapshotsDir(state), manifest.id, "restore.json"), "utf8")).phase).toBe(
      "staging",
    );
    const retry = await f.recover();
    expect(retry.ok ? true : retry.message).toBe(true);
    expect(readdirSync(state).some((name) => name.includes(".partial-"))).toBe(true);
    expect(sqliteRows(f.db)).toEqual([["A"]]);
  });
});

// The steps of the way back that outlive the npm path: `rollBackUpdate` on a signed GitHub release, with the real
// store, snapshot and package, and PM2, the process table and the clock simulated. (The bun/npm refusals are in
// src/update-rollback.test.ts; the success path is in "retains the ... channel" above.)
describe("rollback steps on a signed GitHub release", () => {
  async function arrange() {
    const [a, b] = [next, main];
    const previous = await store.stage(a.sha256, github);
    activateFresh(
      store,
      a.sha256,
      () => [],
      (path) => path === previous.bundlePath,
    );
    const candidate = await store.stage(b.sha256, github);
    const offline = new ReleaseStore(state, store.policy);
    const old = boot(previous.cwd, a.version, 11);
    const plan = planTransition(offline, b.sha256, [old]);
    const db = join(state, "ravi.db");
    writeFileSync(db, "before");
    writeFileSync(db + "-wal", "wal before");
    const snapshot = takeUpdateSnapshot({
      stateDir: state,
      stores: updateStorePaths(state, {}),
      method: "copy",
      previousRelease: a.version,
      targetRelease: b.version,
      distribution: plan.distribution,
    });
    writeFileSync(db, "after");
    writeFileSync(db + "-wal", "wal after");
    offline.activate(b.sha256, a.sha256, (path) => path === candidate.bundlePath);
    const active = boot(candidate.cwd, b.version, 22);
    const processes: Pm2Process[] = [active];
    const commands: string[] = [];
    let clock = 1_000_000;
    let started = false;
    let afterStart: (() => void) | null = null;
    const deps = {
      stateDir: state,
      dumpPath: join(root, "dump.pm2"),
      releaseStore: offline,
      plan,
      manifest: snapshot,
      bunPath: "/fixture/bun",
      previousProcesses: [{ name: "ravi", status: "online", pid: 22, createdAt: active.createdAt! }],
      getProcesses: () => processes,
      pidAlive: (_pid: number) => false,
      legacyServices: () => [],
      acquireOwnership: () => ({ release() {} }),
      settleLeftovers: () => "none" as const,
      schemaPhase: (_process: unknown) => "ready" as "waiting" | "owned" | "ready" | null,
      stabilityWindowMs: 1_000,
      exitTimeoutMs: 1_000,
      startTimeoutMs: 1_000,
      // A simulated clock: every wait moves it, so no test waits for real.
      now: () => clock,
      wait: async (ms: number) => {
        clock += ms;
        if (started) afterStart?.();
      },
      log: () => {},
      env: { HOME: root, RAVI_STATE_DIR: state },
      run: async (bin: string, args: string[]) => {
        commands.push([bin, ...args].join(" "));
        if (bin === "pm2" && args[0] === "delete") processes.length = 0;
        else if (bin === "/fixture/bun" && args[3] === previous.bundlePath && args[4] === "daemon") {
          processes.push(boot(previous.cwd, a.version, 33));
          started = true;
        } else if (bin !== "pm2" || args[0] !== "save") throw new Error("unexpected subprocess");
        if (args[0] === "save") writeFileSync(join(root, "dump.pm2"), JSON.stringify(saved(processes)));
        return { success: true, output: "" };
      },
    };
    return {
      deps,
      commands,
      processes,
      offline,
      a,
      b,
      previous,
      db,
      onceStarted: (change: () => void) => {
        afterStart = change;
      },
    };
  }

  it("waits for a removed process that is still alive and then stops, with the state untouched and nothing started", async () => {
    const f = await arrange();
    const outcome = await rollBackUpdate({ ...f.deps, pidAlive: (pid) => pid === 22 });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.step).toBe("stop");
    expect(outcome.message).toContain("did not exit");
    // Removed, but nothing restored and nothing started beside a live process.
    expect(f.commands).toEqual(["pm2 delete 22"]);
    expect(readFileSync(f.db, "utf8")).toBe("after");
    expect(f.offline.current()).toEqual(f.b);
  });

  it("ends at step boot, with no runner, when the restored daemon runs but never reaches ready", async () => {
    const f = await arrange();
    const outcome = await rollBackUpdate({ ...f.deps, schemaPhase: () => "waiting" });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.step).toBe("boot");
    expect(outcome.message).toContain("did not report ready on that state");
    expect(outcome.message).toContain("The channel runner was not started");
    expect(f.processes.some((p) => p.name === "ravi-channels")).toBe(false);
    // The state was restored before the start; the pointer never moved back.
    expect(readFileSync(f.db, "utf8")).toBe("before");
    expect(f.offline.current()).toEqual(f.b);
    expect(f.commands.some((c) => c.includes("install -g") || c.includes("npm"))).toBe(false);
    expect(f.commands.some((c) => c.endsWith(`${f.previous.bundlePath} daemon start`))).toBe(true);
  });

  it("fails when the restored daemon is replaced (a new pid) inside the stability window", async () => {
    const f = await arrange();
    let swapped = false;
    f.onceStarted(() => {
      // From the first wait after the daemon started: PM2 restarts it under a new pid.
      if (swapped || !f.processes.some((p) => p.pid === 33)) return;
      swapped = true;
      const index = f.processes.findIndex((p) => p.pid === 33);
      f.processes[index] = boot(f.previous.cwd, f.a.version, 44);
    });
    const outcome = await rollBackUpdate({ ...f.deps, stabilityWindowMs: 5_000 });
    expect(swapped).toBe(true);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.step).toBe("verify");
    expect(outcome.message).toContain("did not stay up");
    expect(f.offline.current()).toEqual(f.b);
  });

  it("fails when the restored daemon leaves ready inside the stability window", async () => {
    const f = await arrange();
    let leave = false;
    f.onceStarted(() => {
      leave = true;
    });
    const outcome = await rollBackUpdate({
      ...f.deps,
      stabilityWindowMs: 5_000,
      schemaPhase: () => (leave ? "waiting" : "ready"),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.step).toBe("verify");
    expect(f.offline.current()).toEqual(f.b);
  });

  it("ends an error thrown inside a step as a failure of that step, never as a thrown error", async () => {
    const f = await arrange();
    const outcome = await rollBackUpdate({
      ...f.deps,
      run: async (bin: string, args: string[]) => {
        if (bin === "pm2" && args[0] === "delete") throw new Error("pm2 exploded");
        return { success: true, output: "" };
      },
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.step).toBe("stop");
    expect(outcome.message).toContain("pm2 exploded");
    expect(readFileSync(f.db, "utf8")).toBe("after");
  });

  it("refuses to restore while the target's PM2 entry cannot be removed, and starts nothing", async () => {
    const f = await arrange();
    const outcome = await rollBackUpdate({
      ...f.deps,
      run: async (bin: string, args: string[]) => {
        f.commands.push([bin, ...args].join(" "));
        return bin === "pm2" && args[0] === "delete"
          ? { success: false, output: "refused" }
          : { success: true, output: "" };
      },
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.step).toBe("stop");
    expect(f.commands).toEqual(["pm2 delete 22"]);
    expect(readFileSync(f.db, "utf8")).toBe("after");
  });
});

describe("detached spawn primitive with inert programs only", () => {
  it("writes a durable fixture response after its disposable parent is killed", async () => {
    const home = mkdtempSync(join(root, "fixture-home-"));
    const worker = join(home, "fake-worker.js");
    const caller = join(home, "fake-caller.js");
    const ready = join(home, "ready");
    const trigger = join(home, "trigger");
    const result = join(home, "result.json");
    const detached = join(import.meta.dir, "../../distribution/detached.ts");
    const flags = ["--no-install", "--no-env-file", "--config=/dev/null"];
    writeFileSync(
      worker,
      `
      import { existsSync, writeFileSync, renameSync, fsyncSync, openSync, closeSync } from "node:fs";
      if (process.env.HOME !== process.cwd() || process.env.PATH !== process.cwd()) process.exit(2);
      writeFileSync("ready", "fixture");
      for (let i = 0; i < 500; i++) {
        if (existsSync("trigger")) {
          const fd = openSync("result.tmp", "wx", 0o600);
          writeFileSync(fd, JSON.stringify({ mock: true, survived: true }));
          fsyncSync(fd);
          closeSync(fd);
          renameSync("result.tmp", "result.json");
          process.exit(0);
        }
        await Bun.sleep(20);
      }
      process.exit(3);
    `,
    );
    writeFileSync(
      caller,
      `
      import { spawnDetachedSupervisor } from ${JSON.stringify(detached)};
      const child = spawnDetachedSupervisor({ command: process.execPath, cwd: process.cwd(),
        env: { ...process.env }, args: [...${JSON.stringify(flags)}, "fake-worker.js"] });
      await Bun.sleep(12000);
      process.exit(4);
    `,
    );
    const parent = spawn([process.execPath, ...flags, caller], {
      cwd: home,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      env: {
        HOME: home,
        TMPDIR: home,
        PATH: home,
        BUN_INSTALL_CACHE_DIR: join(home, "cache"),
        PM2_HOME: join(home, "pm2"),
        RAVI_STATE_DIR: join(home, "state"),
        NATS_URL: "disabled",
        BUN_CONFIG_INSTALL_AUTO: "disable",
      },
    });
    try {
      for (let i = 0; i < 250 && !existsSync(ready) && parent.exitCode === null; i++) await sleep(20);
      expect(existsSync(ready)).toBe(true);
      expect(existsSync(result)).toBe(false);
    } finally {
      // Only the child created by this call. Never signal a numeric PID or the detached worker.
      parent.kill("SIGKILL");
      await parent.exited;
    }
    expect(parent.signalCode).toBe("SIGKILL");
    writeFileSync(trigger, "after parent exit");
    for (let i = 0; i < 250 && !existsSync(result); i++) await sleep(20);
    expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ mock: true, survived: true });
  }, 20000);
});
