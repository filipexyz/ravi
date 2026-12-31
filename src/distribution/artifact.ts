import { createHash, createPublicKey, verify } from "node:crypto";
import { semver } from "bun";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { resolveAccountHome } from "../utils/account-home.js";

export const REPOSITORY = "filipexyz/ravi";
export const LIMITS = {
  manifest: 16 * 1024 ** 2,
  files: 60000,
  file: 512 * 1024 ** 2,
  total: 1536 * 1024 ** 2,
  path: 768,
  depth: 32,
  directories: 30000,
  policy: 256 * 1024,
};
export type Channel = "latest" | "next";
export type Platform = "darwin-arm64" | "darwin-x64" | "linux-arm64-gnu" | "linux-x64-gnu";
export type Pin = {
  channel: Channel;
  version: string;
  commit: string;
  platform: Platform;
  sha256: string;
};
export type Policy = { repository: string; heads: Partial<Record<Channel, string>>; releases: Pin[] };
type Entry = { path: string; bytes: number; sha256: string; executable: boolean };
export type Manifest = Omit<Pin, "sha256"> & {
  format: "ravi.files.v1";
  repository: string;
  branch: "main" | "dev";
  bytes: number;
  sha256: string;
  files: Entry[];
};

export function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(`GitHub distribution refused: ${reason}`);
}

export function hostPlatform(os = process.platform, arch = process.arch, gnu?: boolean): Platform {
  check(arch === "arm64" || arch === "x64", "unsupported architecture");
  if (os === "darwin") return `darwin-${arch}`;
  // The schema lock uses libc.so.6. Never guess a libc from a package's available variants.
  check(os === "linux", "unsupported OS");
  const report =
    gnu === undefined ? (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } }) : null;
  check(gnu ?? report?.header?.glibcVersionRuntime, "Linux requires verified glibc");
  return `linux-${arch}-gnu`;
}

export const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const routes = Object.freeze({
  latest: Object.freeze({ branch: "main", prerelease: false } as const),
  next: Object.freeze({ branch: "dev", prerelease: true } as const),
});
export function releaseRoute(channel: Channel) {
  check(channelName(channel), "invalid release channel");
  return routes[channel];
}
export const branchFor = (channel: Channel) => releaseRoute(channel).branch;
export function buildChannel(branch: string): Channel {
  check(branch === routes.latest.branch || branch === routes.next.branch, "unrecognized build branch");
  return branch === routes.latest.branch ? "latest" : "next";
}
export function targetChannel(saved: Channel | undefined, stable?: boolean, next?: boolean): Channel {
  check(saved === undefined || channelName(saved), "invalid saved channel");
  check(
    [stable, next].every((v) => v === undefined || typeof v === "boolean") && !(stable && next),
    "conflicting selectors",
  );
  return next ? "next" : stable ? "latest" : (saved ?? "latest");
}
export const stem = (p: Omit<Pin, "sha256">) => `ravi-${p.channel}-${p.version}-${p.platform}`;
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const channelName = (v: unknown): v is Channel => v === "latest" || v === "next";

export function validatePolicy(policy: Policy, platform: Platform): Policy {
  check(policy?.repository === REPOSITORY && policy.heads && Array.isArray(policy.releases), "invalid trust policy");
  const seen = new Set<string>();
  for (const pin of policy.releases) {
    check(
      channelName(pin.channel) &&
        pin.platform === platform &&
        hash(pin.sha256) &&
        typeof pin.commit === "string" &&
        /^[a-f0-9]{40}$/.test(pin.commit) &&
        typeof pin.version === "string" &&
        /^3\.\d{6}\.[1-9]\d{0,7}$/.test(pin.version),
      "invalid release authorization",
    );
    check(!seen.has(pin.version) && !seen.has(pin.sha256), "ambiguous version or hash");
    seen.add(pin.version);
    seen.add(pin.sha256);
  }
  for (const [name, version] of Object.entries(policy.heads)) {
    check(
      channelName(name) && policy.releases.some((p) => p.channel === name && p.version === version),
      "invalid channel head",
    );
  }
  return policy;
}

// The user cannot redirect the trust root via HOME, RAVI_STATE_DIR, the cwd or an asset URL.
// The operator replaces these two files out of band. A torn replacement denies service.
export function verifySignature(publicKey: string, bytes: Buffer, signature: string) {
  check(
    hash(publicKey) && typeof signature === "string" && /^[0-9a-f]{128}$/.test(signature),
    "invalid signature encoding",
  );
  const key = createPublicKey({
    format: "der",
    type: "spki",
    key: Buffer.from("302a300506032b6570032100" + publicKey, "hex"),
  });
  check(verify(null, bytes, key, Buffer.from(signature, "hex")), "catalog signature invalid");
}

// Two anchor forms. A PINNED anchor (catalogSha256 present) accepts exactly one
// catalog, the original out-of-band model: every release needs a new anchor.
// A KEY anchor ({ publicKey, epoch }) fixes only the signing key and a generation
// floor: any catalog signed by that key, unexpired, with epoch >= the floor is
// accepted, so a new release only needs a new signed catalog. Rollback above the
// floor is stopped where catalogs are installed (installCatalog never goes back).
export type Anchor = { publicKey: string; epoch: number; catalogSha256?: string };
export type Catalog = Policy & { epoch: number; expiresAt: number };
export type Envelope = { payload: string; signature: string };
export function checkCatalog(anchor: Anchor, catalog: Catalog, platform: Platform, now: number) {
  check(
    Number.isSafeInteger(anchor.epoch) &&
      anchor.epoch > 0 &&
      Number.isSafeInteger(catalog.epoch) &&
      (anchor.catalogSha256 === undefined ? catalog.epoch >= anchor.epoch : anchor.epoch === catalog.epoch),
    "catalog epoch mismatch",
  );
  check(Number.isSafeInteger(catalog.expiresAt) && catalog.expiresAt > now, "catalog expired");
  return validatePolicy(catalog, platform);
}

export function validateAnchor(anchor: Anchor): Anchor {
  check(
    anchor &&
      typeof anchor === "object" &&
      hash(anchor.publicKey) &&
      Number.isSafeInteger(anchor.epoch) &&
      anchor.epoch > 0 &&
      (anchor.catalogSha256 === undefined || hash(anchor.catalogSha256)) &&
      Object.keys(anchor).every((k) => k === "publicKey" || k === "epoch" || k === "catalogSha256"),
    "invalid trust anchor",
  );
  return anchor;
}

export type PinnedAnchor = Anchor & { catalogSha256: string };
// Overloads: the LAST one is what `Parameters<typeof authenticateCatalog>` sees, so
// code typed against the original pinned anchor (offline migration evidence binds
// catalogSha256) keeps the non-optional field; key anchors use the first one.
export function authenticateCatalog(anchor: Anchor, envelope: Envelope, platform: Platform, now?: number): Catalog;
export function authenticateCatalog(
  anchor: PinnedAnchor,
  envelope: Envelope,
  platform: Platform,
  now?: number,
): Catalog;
export function authenticateCatalog(anchor: Anchor, envelope: Envelope, platform: Platform, now = Date.now()): Catalog {
  validateAnchor(anchor);
  check(typeof envelope?.payload === "string", "missing catalog");
  const bytes = Buffer.from(envelope.payload, "utf8");
  check(bytes.length <= LIMITS.policy, "catalog too large");
  check(anchor.catalogSha256 === undefined || digest(bytes) === anchor.catalogSha256, "catalog not pinned");
  verifySignature(anchor.publicKey, bytes, envelope.signature);
  return checkCatalog(anchor, JSON.parse(bytes.toString("utf8")), platform, now) as Catalog;
}

export const trustFileNames = (platform: Platform) => ({
  anchor: ".ravi-release-trust-" + platform + ".json",
  catalog: ".ravi-release-catalog-" + platform + ".json",
});

function operatorHome(): string {
  const home = resolveAccountHome();
  check(home, "cannot establish account home");
  return home;
}

export function readOperatorFile(name: string, home = operatorHome()) {
  const fd = openSync(join(home, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(
      stat.isFile() &&
        stat.uid === process.getuid?.() &&
        stat.nlink === 1 &&
        !(stat.mode & 0o077) &&
        stat.size > 0 &&
        stat.size <= LIMITS.policy,
      "unsafe operator trust file",
    );
    const raw = Buffer.alloc(stat.size);
    check(readSync(fd, raw, 0, raw.length, 0) === raw.length, "short operator trust file");
    return JSON.parse(raw.toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

// `now` is the clock the expiry is judged against. Only the identity check of the running CLI, before a newer catalog
// is fetched, passes 0: it confirms a release this install already activated and authorizes nothing new.
export function operatorPolicy(platform = hostPlatform(), now = Date.now(), home?: string): Policy {
  const names = trustFileNames(platform);
  return authenticateCatalog(
    readOperatorFile(names.anchor, home),
    readOperatorFile(names.catalog, home),
    platform,
    now,
  );
}

/**
 * Thrown by installCatalog when the new catalog already replaced the old one (the rename happened) and only the
 * durability step that follows failed. Every other throw of installCatalog happens before the replacement.
 */
export class CatalogWrittenError extends Error {
  constructor(cause: unknown) {
    super(`catalog written, directory sync failed: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    this.name = "CatalogWrittenError";
  }
}

const syncDirectory = (dir: string) => {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

// Replaces the operator catalog with a newer signed one, never touching the anchor.
// Refused: another key, expired, below the anchor floor, or OLDER than the catalog
// already installed; the same generation is accepted only with the same bytes.
// Requires a key anchor: a pinned anchor keeps one catalog per anchor.
export function installCatalog(
  envelope: Envelope,
  platform = hostPlatform(),
  now = Date.now(),
  home = operatorHome(),
  hooks: { syncDirectory?: (dir: string) => void } = {},
) {
  const names = trustFileNames(platform);
  const anchor = validateAnchor(readOperatorFile(names.anchor, home));
  check(anchor.catalogSha256 === undefined, "pinned trust anchor: replace anchor and catalog together");
  const next = authenticateCatalog(anchor, envelope, platform, now);
  let current: Catalog | null = null;
  let installed: Envelope | null = null;
  try {
    installed = readOperatorFile(names.catalog, home);
  } catch (cause) {
    check((cause as NodeJS.ErrnoException).code === "ENOENT", "unreadable installed catalog");
  }
  if (installed) {
    // An expired installed catalog still counts for its generation: no going back.
    current = authenticateCatalog(anchor, installed, platform, 0);
    check(next.epoch >= current.epoch, "catalog generation older than the installed one");
    if (next.epoch === current.epoch) {
      check(installed.payload === envelope.payload, "different catalog with the same generation");
      return { catalog: next, changed: false };
    }
  }
  // Only the signed fields are written, and the exact bytes are measured against the limit the reader enforces
  // before the temporary file exists: a catalog that could not be read back never replaces the installed one.
  const bytes = Buffer.from(JSON.stringify({ payload: envelope.payload, signature: envelope.signature }) + "\n");
  check(bytes.length <= LIMITS.policy, "catalog file larger than the operator file limit");
  const tmp = join(home, names.catalog + ".tmp-" + process.pid);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeAll(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, join(home, names.catalog));
  try {
    (hooks.syncDirectory ?? syncDirectory)(home);
  } catch (cause) {
    throw new CatalogWrittenError(cause);
  }
  return { catalog: next, changed: true };
}

export function selectPin(policy: Policy, channel: Channel, version?: string): Pin {
  const head = policy.heads[channel];
  check(head && channelName(channel), "channel is paused or unauthorized");
  const pin = policy.releases.find((p) => p.channel === channel && p.version === (version ?? head));
  check(pin, "release not authorized for this channel");
  return pin;
}

export function validateManifest(raw: Buffer, pin: Pin): Manifest {
  check(raw.length <= LIMITS.manifest && digest(raw) === pin.sha256, "manifest does not match independent pin");
  const m: Manifest = JSON.parse(raw.toString("utf8"));
  check(
    m.format === "ravi.files.v1" &&
      m.repository === REPOSITORY &&
      m.branch === branchFor(pin.channel) &&
      m.channel === pin.channel &&
      m.version === pin.version &&
      m.platform === pin.platform &&
      m.commit === pin.commit,
    "origin, branch, channel, version, commit or platform mismatch",
  );
  check(
    Array.isArray(m.files) &&
      m.files.length <= LIMITS.files &&
      hash(m.sha256) &&
      Number.isSafeInteger(m.bytes) &&
      m.bytes > 0 &&
      m.bytes <= LIMITS.total,
    "invalid payload limits",
  );
  const paths = new Set<string>();
  const directories = new Set<string>();
  let total = 0;
  for (const entry of m.files) {
    check(
      typeof entry.path === "string" &&
        Buffer.byteLength(entry.path) <= LIMITS.path &&
        /^(package\.json|bin\/ravi|(?:dist|node_modules|licenses)\/.+|LICENSE(?:\.md)?|README\.md)$/.test(entry.path),
      "invalid file path",
    );
    const parts = entry.path.split("/");
    check(
      parts.length <= LIMITS.depth &&
        parts.every(
          (part) =>
            part && part !== "." && part !== ".." && Buffer.byteLength(part) <= 255 && !/[\\:\x00-\x1f\x7f]/.test(part),
        ),
      "unsafe or excessive file path",
    );
    check(
      !Object.hasOwn(entry, "link") &&
        !Object.hasOwn(entry, "type") &&
        hash(entry.sha256) &&
        typeof entry.executable === "boolean" &&
        Number.isSafeInteger(entry.bytes) &&
        entry.bytes >= 0 &&
        entry.bytes <= LIMITS.file,
      "invalid file entry",
    );
    const key = entry.path.normalize("NFC").toLowerCase();
    check(!paths.has(key) && !directories.has(key), "file collision");
    paths.add(key);
    for (let parent = dirname(key); parent !== "."; parent = dirname(parent)) {
      check(!paths.has(parent), "file used as directory");
      directories.add(parent);
      check(directories.size <= LIMITS.directories, "too many directories");
    }
    total += entry.bytes;
    check(total <= LIMITS.total, "payload too large");
  }
  check(total === m.bytes, "payload size mismatch");
  const [os, arch] = pin.platform.split("-");
  const sidecar = `dist/sidecars/whatsapp/${os}-${arch === "x64" ? "amd64" : arch}/ravi-whatsapp-sidecar`;
  const native = `${os}-${arch}`;
  for (const required of [
    "package.json",
    "bin/ravi",
    "dist/bundle/index.js",
    "dist/bundle/internal-plugins.json",
    "dist/bundle/bridge-stdio.js",
    "dist/bundle/bridge-hook.js",
    "dist/bundle/codex-hook.js",
    "dist/bundle/app-script-runner.js",
    "dist/bundle/watch-local-state.js",
    "dist/bundle/watch-local-state.md",
    "dist/tui/index.js",
    sidecar,
    "dist/sidecars/whatsapp/SHA256SUMS",
    "dist/sidecars/whatsapp/SOURCE.md",
    "dist/sidecars/whatsapp/LICENSE-GPL-3.0",
    "dist/sidecars/whatsapp/THIRD_PARTY_NOTICES.md",
    `node_modules/@opentui/core-${native}/package.json`,
    `node_modules/@anthropic-ai/claude-agent-sdk-${native}/package.json`,
  ]) {
    check(
      m.files.some(
        (f) => f.path === required && f.bytes && (f.executable || (required !== sidecar && required !== "bin/ravi")),
      ),
      `missing or unusable ${required}`,
    );
  }
  return m;
}

export function writeAll(fd: number, chunk: Uint8Array): void {
  for (let offset = 0; offset < chunk.length; ) {
    const count = writeSync(fd, chunk, offset, chunk.length - offset);
    check(count > 0, "short write");
    offset += count;
  }
}

// An uncompressed stream of regular files in manifest order. No archive metadata,
// special files, nested unpack, links or permission bits from the transport.
export function transfer(input: number, bytes: number, aggregate: ReturnType<typeof createHash>, output?: number) {
  const file = createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.min(bytes, 128 * 1024));
  for (let left = bytes; left; ) {
    const count = readSync(input, buffer, 0, Math.min(left, buffer.length), null);
    check(count, "truncated file");
    left -= count;
    const chunk = buffer.subarray(0, count);
    aggregate.update(chunk);
    file.update(chunk);
    if (output !== undefined) writeAll(output, chunk);
  }
  return file.digest("hex");
}

// durable=false skips the per-file fsync: the caller must make the whole tree durable
// before it becomes visible (ReleaseStore.stage does one filesystem sync before the
// rename that commits the stage). With tens of thousands of files, one fsync each
// saturated the disk of a small VM.
export function unpack(payload: string, root: string, m: Manifest, durable = true): void {
  const fd = openSync(payload, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const aggregate = createHash("sha256");
    check(fstatSync(fd).size === m.bytes, "unexpected payload size");
    mkdirSync(root, { mode: 0o700 });
    for (const entry of m.files) {
      const dest = join(root, entry.path);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const out = openSync(dest, "wx", entry.executable ? 0o700 : 0o600);
      try {
        check(transfer(fd, entry.bytes, aggregate, out) === entry.sha256, "file digest mismatch");
        if (durable) fsyncSync(out);
      } finally {
        closeSync(out);
      }
    }
    check(aggregate.digest("hex") === m.sha256, "payload digest mismatch");
  } finally {
    closeSync(fd);
  }
}

export function verifyTree(root: string, m: Manifest): void {
  const entries = new Map(m.files.map((f) => [f.path, f]));
  const aggregate = createHash("sha256");
  const dirs = new Set<string>();
  for (const entry of m.files) {
    for (let d = dirname(entry.path); d !== "."; d = dirname(d)) dirs.add(d);
  }
  function visit(path: string) {
    check(lstatSync(join(root, path)).isDirectory(), "invalid package root");
    for (const child of readdirSync(join(root, path))) {
      const name = join(path, child);
      const stat = lstatSync(join(root, name));
      if (stat.isDirectory() && dirs.has(name)) visit(name);
      else {
        const entry = entries.get(name);
        check(
          entry &&
            stat.isFile() &&
            stat.nlink === 1 &&
            stat.size === entry.bytes &&
            Boolean(stat.mode & 0o111) === entry.executable,
          "unexpected package entry",
        );
        entries.delete(name);
      }
    }
  }
  visit("");
  check(!entries.size, "missing package files");
  for (const entry of m.files) {
    const fd = openSync(join(root, entry.path), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      check(transfer(fd, entry.bytes, aggregate) === entry.sha256, "cached file digest mismatch");
    } finally {
      closeSync(fd);
    }
  }
  check(aggregate.digest("hex") === m.sha256, "cached package digest mismatch");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  check(pkg.name === "ravi.bot" && pkg.version === m.version, "package identity mismatch");
  verifyOffline(root, m, pkg);
}

// What the bundles still load from node_modules at run time (the `--external`
// flags of build:cli and build:tui). The package ships these and their dependency
// closure, nothing else: everything else is inside dist/. OpenAI, Google GenAI,
// ElevenLabs and E2B are bundled (dynamic imports become lazy chunks with
// --splitting); they used to ship as ~27k files of node_modules.
export const EXTERNALS = [
  "@anthropic-ai/claude-agent-sdk",
  "@anthropic-ai/sdk",
  "ink",
  "react",
  "nats",
  "@opentui/core",
  "@opentui/react",
];

function binaryHeader(path: string, platform: Platform) {
  const fd = openSync(path, "r");
  const bytes = Buffer.alloc(64);
  try {
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return false;
    const arm = platform.includes("arm64");
    if (platform.startsWith("darwin")) {
      return bytes.readUInt32LE() === 0xfeedfacf && bytes.readUInt32LE(4) === (arm ? 0x0100000c : 0x01000007);
    }
    return (
      bytes.readUInt32BE() === 0x7f454c46 &&
      bytes[4] === 2 &&
      bytes[5] === 1 &&
      bytes.readUInt16LE(18) === (arm ? 183 : 62)
    );
  } finally {
    closeSync(fd);
  }
}

type Package = {
  overrides?: Record<string, string>;
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

// Never use require.resolve here: it can satisfy a missing dependency from outside the package.
function verifyOffline(root: string, m: Manifest, pkg: Package) {
  const index = new Set(m.files.map((f) => f.path));
  const [os, cpu] = m.platform.split("-");
  const native = ["@opentui/core-", "@anthropic-ai/claude-agent-sdk-"].map((prefix) => prefix + os + "-" + cpu);
  const wrapper = readFileSync(join(root, "bin/ravi"), "utf8");
  const commands = new Set(wrapper.split("\n").map((line) => line.trim()));
  check(
    wrapper.startsWith("#!/usr/bin/env bash\n") &&
      commands.has('BUNDLE="$PROJECT_DIR/dist/bundle/index.js"') &&
      commands.has("RAVI_BUN=(bun --no-env-file --config=/dev/null)") &&
      commands.has("RAVI_BUN+=(--no-install)") &&
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell expansion the launcher must contain, not a template
      commands.has('exec "${RAVI_BUN[@]}" "$BUNDLE" "$@"'),
    "offline launcher missing",
  );
  const sidecar = m.files.find(
    (f) =>
      f.path.endsWith("/ravi-whatsapp-sidecar") &&
      f.path.includes("/" + os + "-" + (cpu === "x64" ? "amd64" : cpu) + "/"),
  )!;
  check(binaryHeader(join(root, sidecar.path), m.platform), "invalid sidecar platform");
  for (const name of native) {
    check(
      m.files.some(
        (f) =>
          f.path.startsWith("node_modules/" + name + "/") &&
          (name.startsWith("@opentui") || f.executable) &&
          binaryHeader(join(root, f.path), m.platform),
      ),
      "missing platform binary " + name,
    );
  }
  for (const name of EXTERNALS) check(typeof pkg.dependencies?.[name] === "string", "missing external " + name);
  const seen = new Set<string>();
  const moduleContent = new Set<string>();
  for (const f of m.files) {
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(f.path);
    if (match && f.bytes && match[2] !== "package.json" && !/^(readme|licen[cs]e)/i.test(match[2])) {
      moduleContent.add(match[1]);
    }
  }
  function visit(dir: string, p: Package, ancestors: string[]) {
    if (seen.has(dir)) return;
    seen.add(dir);
    const required = { ...p.dependencies };
    for (const [name, range] of Object.entries(p.peerDependencies ?? {})) {
      if (!p.peerDependenciesMeta?.[name]?.optional) required[name] ??= range;
    }
    if (!dir) for (const name of native) required[name] = "*";
    for (const [name, range] of Object.entries(required)) {
      check(/^(@[\w.-]+\/)?[\w-][\w.-]*$/.test(name), "invalid dependency name");
      const paths = [dir, ...ancestors];
      const at = paths.findIndex((base) => index.has(join(base, "node_modules", name, "package.json")));
      check(at >= 0, "missing production dependency " + name);
      const folder = join(paths[at], "node_modules", name);
      const dep: Package = JSON.parse(readFileSync(join(root, folder, "package.json"), "utf8"));
      const alias = /^npm:((?:@[\w.-]+\/)?[\w-][\w.-]*)@([^\s@]+)$/.exec(range);
      check(!range.startsWith("npm:") || alias, "invalid dependency alias " + name);
      const real = alias?.[1] ?? name;
      const override = pkg.overrides && Object.hasOwn(pkg.overrides, real) ? pkg.overrides[real] : undefined;
      if (override !== undefined)
        check(typeof override === "string" && /^\d+\.\d+\.\d+$/.test(override), "invalid version override " + real);
      check(
        dep.name === real &&
          typeof dep.version === "string" &&
          (override !== undefined ? dep.version === override : semver.satisfies(dep.version, alias?.[2] ?? range)),
        "dependency identity or range mismatch " + name,
      );
      check(moduleContent.has(folder), "empty production dependency " + name);
      visit(folder, dep, paths.slice(at));
    }
    for (const name of native) {
      const range = p.optionalDependencies?.[name];
      if (range) {
        const dep = JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8"));
        check(semver.satisfies(dep.version, range), "native version mismatch");
      }
    }
  }
  visit("", pkg, []);
}
