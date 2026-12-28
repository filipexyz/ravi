import { createHash } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync,
  readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  branchFor, buildChannel, releaseRoute, check, digest, hostPlatform, LIMITS, REPOSITORY, stem, transfer, validateManifest,
  operatorPolicy, selectPin, unpack, validatePolicy, verifyTree, type Platform, type Policy, type Channel, type Manifest, type Pin,
} from "../src/distribution/artifact.js";
import { LAB_CUTS_MARKER } from "../src/update-test-cut.js";

export const PLATFORMS = Object.freeze(["darwin-arm64", "darwin-x64", "linux-arm64-gnu", "linux-x64-gnu"] as const);

function syncDirectory(dir: string) {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// A previous attempt may have stopped between links. Never replace a different file.
function matches(path: string, size: number, sha256: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  check(info.isFile() && info.size === size, "existing asset conflict");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size === size && transfer(fd, size, createHash("sha256")) === sha256,
      "existing asset conflict");
    return true;
  } finally {
    closeSync(fd);
  }
}

// Input is a clean, materialized production tree for the build host, never the checkout.
// This produces unsigned candidates. It cannot provision the operator's trust policy.
// `lab`: a rehearsal build that honors injected update cuts (src/update-test-cut.ts). Only it may
// carry the marker; a production pack refuses a tree that has it.
export function pack(root: string, out: string, channel: Channel, commit: string, lab = false): Pin {
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  return packTree(root, out, { version, channel, commit, platform: hostPlatform() }, lab);
}

// The CLI stays host-only. Offline matrix fixtures can supply an explicit target.
export function packTree(root: string, out: string, target: Omit<Pin, "sha256">, lab = false): Pin {
  const { version, channel, commit, platform } = target;
  check(PLATFORMS.includes(platform), "unsupported target");
  check(
    existsSync(join(root, "dist/bundle", LAB_CUTS_MARKER)) === lab,
    lab ? "lab package needs dist/bundle/lab-cuts" : "production package carries the lab cut marker",
  );
  const stage = mkdtempSync(join(out, ".pack-"));
  try {
    const { pin, manifest, raw } = prepare(root, stage, version, channel, commit, platform);
    const prefix = join(out, stem(pin));
    const payload = prefix + ".bin";
    const index = prefix + ".json";
    const hasPayload = matches(payload, manifest.bytes, manifest.sha256);
    const hasIndex = matches(index, raw.length, pin.sha256);
    // link(2) is exclusive. A concurrent winner may cause EEXIST, safe to retry.
    if (!hasPayload) linkSync(join(stage, "payload"), payload);
    syncDirectory(out);
    if (!hasIndex) linkSync(join(stage, "index"), index);
    syncDirectory(out);
    return pin;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function prepare(root: string, stage: string, version: string, channel: Channel, commit: string, platform: Platform) {
  const identity = { version, channel, commit, platform };
  const policy = { repository: REPOSITORY, heads: { [channel]: version }, releases: [{ ...identity, sha256: "0".repeat(64) }] };
  validatePolicy(policy, platform);
  const manifest: Manifest = {
    ...identity, repository: REPOSITORY, format: "ravi.files.v1", branch: branchFor(channel), bytes: 0, sha256: "", files: [],
  };
  const fd = openSync(join(stage, "payload"), "wx", 0o600);
  const hash = createHash("sha256");
  function visit(dir: string, depth: number) {
    check(depth < LIMITS.depth, "too many directory levels");
    for (const name of readdirSync(join(root, dir)).sort()) {
      const path = join(dir, name);
      const file = join(root, path);
      const stat = lstatSync(file);
      if (stat.isDirectory()) {
        visit(path, depth + 1);
        continue;
      }
      check(stat.isFile() && stat.size <= LIMITS.file && manifest.files.length < LIMITS.files, "unsupported package entry");
      manifest.bytes += stat.size;
      check(manifest.bytes <= LIMITS.total, "oversize package");
      const input = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const sha256 = transfer(input, stat.size, hash, fd);
        manifest.files.push({ path, bytes: stat.size, executable: Boolean(stat.mode & 0o111), sha256 });
      } finally {
        closeSync(input);
      }
    }
  }
  try {
    visit("", 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  manifest.sha256 = hash.digest("hex");
  const raw = Buffer.from(JSON.stringify(manifest));
  const pin = { ...identity, sha256: digest(raw) };
  verifyTree(root, validateManifest(raw, pin));
  const index = openSync(join(stage, "index"), "wx", 0o600);
  try {
    writeFileSync(index, raw);
    fsyncSync(index);
  } finally {
    closeSync(index);
  }
  return { pin, manifest, raw };
}

export const channelFor = buildChannel;

// Verify the inventory at the same boundary for CLI and simulated publication.
// Legacy verifiers left no owner record. A matching name is a reason to stop,
// never evidence that an extraction can be ignored, moved or deleted.
function checkInventory(out: string, assets: string[]) {
  const remaining = new Set(assets.map(path => basename(path)));
  // A function, not the property: `check` narrows `remaining.size` to 8, and the loop below empties the set.
  const unmatched = () => remaining.size;
  check(unmatched() === 8, "unexpected asset set");
  let legacy = false;
  for (const file of readdirSync(out, { withFileTypes: true })) {
    if (file.isFile() && remaining.delete(file.name)) continue;
    if (file.isDirectory() && /^\.pack-[a-zA-Z0-9]{6}$/.test(file.name)) {
      // Only the flat, private staging layout produced by prepare() is reserved.
      const stage = readdirSync(join(out, file.name), { withFileTypes: true });
      check(stage.every(f => f.isFile() && (f.name === "payload" || f.name === "index")), "unexpected asset set");
      continue;
    }
    if (file.isDirectory() && /^\.verify-[a-zA-Z0-9]{6}$/.test(file.name)) {
      legacy = true;
      continue;
    }
    check(false, "unexpected asset set");
  }
  check(unmatched() === 0, "unexpected asset set");
  check(!legacy, "legacy verification directory may be active; leave it intact and repack trusted inputs in a new output directory");
}

// This offline gate accepts only a complete externally signed matrix, including the branch SHA.
// It neither signs nor publishes. The caller must authenticate the build reference independently.
export function verifyMatrix(out: string, branch: string, commit: string, version: string,
  policyFor: (platform: Platform) => Policy = operatorPolicy) {
  const channel = channelFor(branch);
  const assets: string[] = [];
  // One private sibling per invocation, even when out is relative. The owning
  // job needs a writable parent. No scan or cleanup of another job's scratch.
  check(lstatSync(out).isDirectory(), "unsafe asset directory");
  const directory = realpathSync(out);
  const parent = dirname(directory);
  check(parent !== directory, "assets require a dedicated directory");
  const scratch = mkdtempSync(join(parent, ".ravi-verify-"));
  try {
    for (const platform of PLATFORMS) {
      const pin = selectPin(validatePolicy(policyFor(platform), platform), channel);
      check(pin.commit === commit && pin.version === version, "unexpected matrix head");
      const prefix = join(out, stem(pin));
      const index = prefix + ".json";
      const payload = prefix + ".bin";
      const info = lstatSync(index);
      check(info.isFile() && info.size <= LIMITS.manifest && lstatSync(payload).isFile(), "unsafe candidate");
      const manifest = validateManifest(readFileSync(index), pin);
      const root = join(scratch, platform);
      unpack(payload, root, manifest);
      verifyTree(root, manifest);
      rmSync(root, { recursive: true });
      assets.push(index, payload);
    }
    checkInventory(out, assets);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { tag: "v" + version, commit, branch, channel, prerelease: releaseRoute(channel).prerelease, assets };
}

if (import.meta.main) {
  const [mode, input, branch, commit, value, ...extra] = process.argv.slice(2);
  check(input && branch && commit && value && !extra.length, "expected mode, input, branch, commit and output or version");
  if (mode === "candidate" || mode === "candidate-lab")
    console.log(JSON.stringify({ unsigned: pack(input, value, channelFor(branch), commit, mode === "candidate-lab") }));
  else {
    check(mode === "verify", "expected candidate, candidate-lab or verify");
    console.log(JSON.stringify(verifyMatrix(input, branch, commit, value)));
  }
}
