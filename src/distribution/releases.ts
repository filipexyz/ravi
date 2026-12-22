import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  readdirSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { safeRealpathSync } from "../fs/safe-realpath.js";
import { join, resolve } from "node:path";
import {
  targetChannel,
  check,
  hostPlatform,
  LIMITS,
  operatorPolicy,
  REPOSITORY,
  selectPin,
  stem,
  unpack,
  validateManifest,
  verifyTree,
  writeAll,
  type Channel,
  type Manifest,
  type Pin,
  type Policy,
} from "./artifact.js";

export type Transition = { from: string; to: string; active: string | null };
type Get = (url: string, options: RequestInit) => Promise<Response>;
type Selection = { stable?: boolean; next?: boolean; version?: string; expectedIntegrity?: string };

export function choose(policy: Policy, saved: Channel | undefined, options: Selection): Pin {
  check([options.next, options.stable, options.version].filter(Boolean).length <= 1, "conflicting selectors");
  check(!options.expectedIntegrity, "npm SRI cannot authorize a GitHub release");
  const channel = targetChannel(saved, options.stable, options.next);
  return selectPin(policy, channel, options.version?.replace(/^v/, ""));
}

export const distributionRoot = (stateDir: string) => resolve(stateDir, "distribution");

export function currentId(stateDir: string): string | null {
  const current = join(distributionRoot(stateDir), "current");
  if (!lstatSync(current, { throwIfNoEntry: false })) return null;
  const match = /^releases\/([a-f0-9]{64})\/package$/.exec(readlinkSync(current));
  check(match, "invalid active release pointer");
  return match[1];
}

export function releaseId(stateDir: string, root: string | null): string | null {
  if (!root) return null;
  const path = resolve(root);
  const base = distributionRoot(stateDir);
  if (!path.startsWith(base + "/")) {
    check(!/\/distribution\/releases\/[^/]+\/package$/.test(path), "wrong state directory for distribution");
    return null;
  }
  const match = /^\/releases\/([a-f0-9]{64})\/package$/.exec(path.slice(base.length));
  check(match, "unexpected distribution location");
  return match[1];
}

// gzip: the asset is a gzip stream of the payload. The limit and every check apply to
// the DECOMPRESSED bytes, so a compression bomb stops at the manifest size.
export async function receive(get: Get, url: string, limit: number, accept: (data: Uint8Array) => void, gzip = false) {
  const signal = AbortSignal.timeout(120_000);
  const trusted = (value: string) => {
    const host = new URL(value);
    check(
      !host.username &&
        !host.password &&
        ["https://github.com", "https://release-assets.githubusercontent.com"].includes(host.origin),
      "untrusted download host",
    );
  };
  let response: Response;
  for (let count = 0; ; count++) {
    trusted(url);
    response = await get(url, {
      signal,
      redirect: "manual",
      credentials: "omit",
      headers: { "Accept-Encoding": "identity" },
    });
    if (response.url) trusted(response.url);
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    await response.body?.cancel();
    const next = response.headers.get("location");
    check(next && count < 3, "invalid release redirect");
    url = new URL(next, url).href;
  }
  if (gzip && response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  check(response.status === 200 && response.body, "release asset unavailable");
  const body: ReadableStream<Uint8Array> = gzip
    ? response.body.pipeThrough(
        new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
      )
    : response.body;
  const reader = body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      check(size <= limit, "download limit exceeded");
      accept(value);
    }
    return size;
  } finally {
    await reader.cancel();
  }
}

// One sync of the filesystem that holds `dir` (Linux `sync -f` = syncfs(2); macOS
// `sync`). Returns false when no sync tool ran, so the caller falls back to
// per-file fsync. Used once per staged release instead of one fsync per file.
export function syncFilesystem(dir: string, run = spawnSync): boolean {
  const args = process.platform === "linux" ? ["-f", dir] : [];
  for (const bin of ["/usr/bin/sync", "/bin/sync"]) {
    const result = run(bin, args, { stdio: "ignore", timeout: 300_000 });
    if (!result.error) {
      check(result.status === 0, "filesystem sync failed");
      return true;
    }
  }
  return false;
}

export function flush(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function pruneAbandonedStages(directory: string, probe = process.kill) {
  for (const name of readdirSync(directory)) {
    const match = /^\.stage-([1-9]\d{0,8})-[A-Za-z0-9]{6}$/.exec(name);
    if (!match) continue;
    const dir = join(directory, name);
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info?.isDirectory() || info.uid !== process.getuid?.()) continue;
    try {
      probe(Number(match[1]), 0);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ESRCH") rmSync(dir, { recursive: true, force: true });
    }
  }
}

// A legacy global install (npm/Bun) that the first hop leaves. Not a release: it has no
// catalog entry, no package and no install authority. It is recorded locally, by the
// identity the live daemon proved, so the return can bring it back exactly as it was.
export type LegacyRecord = {
  kind: "ravi.legacy-global.v1";
  version: string;
  root: string;
  bundleSha256: string;
  bundleBytes: number;
};
export const legacyId = (record: LegacyRecord) => createHash("sha256").update(JSON.stringify(record)).digest("hex");

export class ReleaseStore {
  readonly base: string;
  readonly policy: Policy;
  private readonly refresh: () => Policy;
  // Injectable for tests (e.g. to force the per-file fsync fallback).
  syncFilesystem: (dir: string) => boolean = syncFilesystem;
  constructor(
    readonly stateDir: string,
    fixtures?: Policy,
    refresh?: () => Policy,
  ) {
    this.refresh = refresh ?? (() => fixtures ?? operatorPolicy());
    this.policy = this.refresh();
    this.base = distributionRoot(stateDir);
  }

  /**
   * A store for the return to a recorded legacy predecessor: it reads ONLY local facts (the legacy
   * record, the journal, historical manifests) and never the catalog, so an expired or unreadable
   * catalog cannot keep a customer from going back to A (B6). It authorizes nothing: with an empty
   * policy, staging or activating any catalog release is refused.
   */
  static recovery(stateDir: string): ReleaseStore {
    const empty: Policy = { repository: REPOSITORY, heads: {}, releases: [] };
    return new ReleaseStore(stateDir, empty, () => empty);
  }

  /** The first hop from a recorded legacy install: decided by local facts, never by the catalog (B6, B13). */
  isLegacyHop(pair: Transition | undefined | null): boolean {
    return Boolean(pair && pair.active === null && this.legacy(pair.from));
  }

  pin(id: string): Pin {
    const pin = this.policy.releases.find((p) => p.sha256 === id);
    if (pin) return pin;
    const legacy = this.legacy(id);
    check(legacy, "release is not trusted");
    // Descriptive only: a legacy record never selects, installs or authorizes anything.
    return { channel: "latest", version: legacy.version, commit: "", platform: hostPlatform(), sha256: id };
  }

  // The recorded legacy predecessor with this id, or null. Never authority for an install.
  legacy(id: string): LegacyRecord | null {
    check(/^[a-f0-9]{64}$/.test(id), "invalid release id");
    const path = join(this.base, "legacy", id + ".json");
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 4096) return null;
    const record = JSON.parse(readFileSync(path, "utf8")) as LegacyRecord;
    check(
      record.kind === "ravi.legacy-global.v1" &&
        legacyId(record) === id &&
        /\/node_modules\/ravi\.bot$/.test(record.root),
      "invalid legacy record",
    );
    return record;
  }

  rememberLegacy(record: LegacyRecord): string {
    const id = legacyId(record);
    if (this.legacy(id)) return id;
    const dir = join(this.base, "legacy");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, ".tmp-" + randomUUID());
    writeFileSync(tmp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    flush(tmp);
    renameSync(tmp, join(dir, id + ".json"));
    flush(dir);
    return id;
  }

  current() {
    const id = currentId(this.stateDir);
    return id ? this.pin(id) : null;
  }

  // The journal already pins this manifest. It may describe a revoked B. No executable authority.
  historical(id: string) {
    return ReleaseStore.historical(this.stateDir, id);
  }

  static historical(state: string, id: string) {
    check(/^[a-f0-9]{64}$/.test(id), "invalid historical manifest id");
    const root = join(distributionRoot(state), "releases", id);
    const index = join(root, "manifest.json");
    const stat = lstatSync(index);
    check(
      stat.isFile() && stat.size <= LIMITS.manifest && safeRealpathSync(root) === root,
      "unsafe historical manifest",
    );
    const raw = readFileSync(index);
    const { version, channel, commit, platform } = JSON.parse(raw.toString("utf8"));
    const pin = { version, channel, commit, platform, sha256: id };
    const manifest = validateManifest(raw, pin);
    return { version: manifest.version, manifest, pin, bundlePath: join(root, "package/dist/bundle/index.js") };
  }

  local(id: string) {
    const legacy = this.policy.releases.some((p) => p.sha256 === id) ? null : this.legacy(id);
    if (legacy) {
      // The global package is the user's, not ours: prove it is still the bundle the daemon ran.
      const bundlePath = join(legacy.root, "dist/bundle/index.js");
      const bytes = readFileSync(bundlePath);
      check(
        bytes.length === legacy.bundleBytes && createHash("sha256").update(bytes).digest("hex") === legacy.bundleSha256,
        "legacy installation changed since the migration",
      );
      const pin = this.pin(id);
      const manifest = {
        version: legacy.version,
        channel: pin.channel,
        commit: "",
        platform: pin.platform,
        format: "ravi.files.v1",
        repository: REPOSITORY,
        branch: "main",
        bytes: bytes.length,
        sha256: legacy.bundleSha256,
        files: [{ path: "dist/bundle/index.js", bytes: bytes.length, sha256: legacy.bundleSha256, executable: false }],
      } as Manifest;
      return { cwd: legacy.root, version: legacy.version, bundlePath, pin, manifest };
    }
    const pin = this.pin(id);
    const root = join(this.base, "releases", id);
    const index = join(root, "manifest.json");
    const stat = lstatSync(index);
    check(stat.isFile() && stat.size <= LIMITS.manifest && safeRealpathSync(root) === root, "unsafe cached release");
    const manifest = validateManifest(readFileSync(index), pin);
    const cwd = join(root, "package");
    verifyTree(cwd, manifest);
    return { cwd, version: pin.version, bundlePath: join(cwd, "dist/bundle/index.js"), pin, manifest };
  }

  async stage(id: string, get: Get = fetch) {
    const pin = this.pin(id);
    const releases = join(this.base, "releases");
    const dest = join(releases, id);
    for (const dir of [this.base, releases]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = lstatSync(dir);
      check(
        stat.isDirectory() && safeRealpathSync(dir) === dir && !(stat.mode & 0o077) && stat.uid === process.getuid?.(),
        "unsafe distribution directory",
      );
    }
    pruneAbandonedStages(releases);
    if (lstatSync(dest, { throwIfNoEntry: false })) return this.local(id);
    const stage = mkdtempSync(join(releases, ".stage-" + process.pid + "-"));
    const url = `https://github.com/${REPOSITORY}/releases/download/v${pin.version}/${stem(pin)}`;
    try {
      const parts: Buffer[] = [];
      await receive(get, url + ".json", LIMITS.manifest, (chunk) => parts.push(Buffer.from(chunk)));
      const raw = Buffer.concat(parts);
      const m = validateManifest(raw, pin);
      const payload = join(stage, "payload");
      const fd = openSync(payload, "wx", 0o600);
      try {
        const hash = createHash("sha256");
        const sink = (chunk: Uint8Array) => {
          hash.update(chunk);
          writeAll(fd, chunk);
        };
        // Compressed transport first; an older release without it falls back to the raw payload.
        const bytes =
          (await receive(get, url + ".bin.gz", m.bytes, sink, true)) ??
          (await receive(get, url + ".bin", m.bytes, sink));
        check(bytes === m.bytes && hash.digest("hex") === m.sha256, "payload digest mismatch");
      } finally {
        closeSync(fd);
      }
      const root = join(stage, "package");
      unpack(payload, root, m, false);
      unlinkSync(payload);
      verifyTree(root, m);
      writeFileSync(join(stage, "manifest.json"), raw, { flag: "wx", mode: 0o600 });
      // Durability before the commit point (the rename below): one sync of the
      // filesystem covers every file and directory of the stage. Only if no sync
      // tool runs, fall back to one fsync per file and per directory.
      if (!this.syncFilesystem(stage)) {
        const directories = new Set<string>([root]);
        for (const entry of m.files) {
          flush(join(root, entry.path));
          const parts = entry.path.split("/");
          parts.pop();
          while (parts.length) {
            directories.add(join(root, ...parts));
            parts.pop();
          }
        }
        flush(join(stage, "manifest.json"));
        for (const dir of [...directories].sort((a, b) => b.length - a.length)) flush(dir);
      }
      flush(stage);
      renameSync(stage, dest);
      flush(releases);
      flush(this.base);
      flush(this.stateDir);
      return {
        cwd: join(dest, "package"),
        version: pin.version,
        bundlePath: join(dest, "package/dist/bundle/index.js"),
        pin,
        manifest: m,
      };
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }

  reauthorize(id: string, update = false) {
    const policy = this.refresh();
    // A legacy predecessor is the user's own installation: returning to it needs no catalog.
    if (!update && !policy.releases.some((p) => p.sha256 === id) && this.legacy(id)) return;
    const pin = this.pin(id);
    check(
      policy.releases.some(
        (p) =>
          p.sha256 === id &&
          p.channel === pin.channel &&
          p.version === pin.version &&
          p.commit === pin.commit &&
          p.platform === pin.platform,
      ),
      "authorization revoked",
    );
    if (update) selectPin(policy, pin.channel, pin.version);
  }

  // Called under update.lock. The link names an immutable manifest which holds the channel, version,
  // repository and platform together. A stale writer cannot promote over another completed transaction.
  activate(id: string, expected: string | null, healthy: (bundle: string) => boolean, rollback = false) {
    if (!this.policy.releases.some((p) => p.sha256 === id) && this.legacy(id)) {
      // Return to the legacy install: it is unmanaged again, so the pointer goes away.
      check(rollback, "a legacy installation cannot be activated");
      check(healthy(this.local(id).bundlePath), "health check failed");
      check(currentId(this.stateDir) === expected, "active version changed");
      if (expected !== null) unlinkSync(join(this.base, "current"));
      flush(this.base);
      return;
    }
    const target = this.local(id);
    check(healthy(target.bundlePath), "health check failed");
    this.reauthorize(id, !rollback);
    check(currentId(this.stateDir) === expected, "active version changed");
    const tmp = join(this.base, ".current-" + randomUUID());
    symlinkSync(`releases/${id}/package`, tmp);
    try {
      renameSync(tmp, join(this.base, "current"));
    } catch (cause) {
      unlinkSync(tmp);
      throw cause;
    }
    // The rename is the commit point. Keep a pending journal on durability errors.
    flush(this.base);
  }
}

export function verifyPredecessor(
  store: ReleaseStore,
  transition: Transition,
  running: {
    version: string | null;
    bundleHash: string | undefined;
    root: string | null;
    aligned: boolean;
  },
) {
  const previous = store.local(transition.from);
  const candidate = store.pin(transition.to);
  const active = store.current();
  check(
    (previous.version !== candidate.version || (!active && transition.from === transition.to)) &&
      running.aligned &&
      running.version === previous.version &&
      running.bundleHash === previous.manifest.files.find((f) => f.path === "dist/bundle/index.js")?.sha256,
    "cannot prove previous boot against offline package",
  );
  if (active) {
    check(
      active.sha256 === transition.from && running.root === previous.cwd,
      "running installation differs from pointer",
    );
  } else {
    check(running.root?.endsWith("/node_modules/ravi.bot"), "migration requires a verified global installation");
  }
  return previous;
}
