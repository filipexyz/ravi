// Local rehearsal only. No Git, network, operator policy, signing key or publication adapter.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  authenticateCatalog, check, digest, LIMITS, REPOSITORY, releaseRoute, selectPin, stem, validateManifest, validatePolicy,
  type Channel, type Pin, type Platform, type Policy,
} from "../src/distribution/artifact.js";
import { channelFor, packTree, PLATFORMS, verifyMatrix } from "./pack-github-release.js";

type Source = Readonly<{
  repository: string;
  branch: string;
  approvedSha: string;
  checkoutSha: string;
  version: string;
}>;

const issued = new WeakSet<object>();

// Model a trusted CI decision. The caller supplies the independent branch approval.
// No version bump commit: the approved, checked out and tagged SHA must coincide.
export function planCheckout(source: Omit<Source, "checkoutSha">) {
  const { repository, branch, approvedSha, version } = source;
  const channel = channelFor(branch);
  check(repository === REPOSITORY && typeof approvedSha === "string" && /^[a-f0-9]{40}$/.test(approvedSha) &&
    approvedSha !== "0".repeat(40), "unapproved source");
  check(typeof version === "string" && /^3\.\d{6}\.[1-9]\d{0,7}$/.test(version), "invalid version");
  const date = "20" + version.slice(2, 4) + "-" + version.slice(4, 6) + "-" + version.slice(6, 8);
  const time = Date.parse(date + "T00:00:00Z");
  check(Number.isFinite(time) && new Date(time).toISOString().startsWith(date), "invalid release date");
  // No branch ref and no version-bump commit between approval and assembly.
  return Object.freeze({ repository, branch, channel, version, ref: approvedSha,
    tag: "v" + version, prerelease: releaseRoute(channel).prerelease });
}

export function describeRelease(source: Source) {
  const { ref, ...approved } = planCheckout(source);
  const checkoutSha = source.checkoutSha;
  check(checkoutSha === ref, "unapproved source");
  const descriptor = Object.freeze({ ...approved, commit: ref, approvedSha: ref, checkoutSha });
  issued.add(descriptor);
  return descriptor;
}

type Descriptor = ReturnType<typeof describeRelease>;
export type Matrix<T> = ReadonlyMap<Platform, T>;
type Envelope = Parameters<typeof authenticateCatalog>[1];
type Anchor = Parameters<typeof authenticateCatalog>[0];
type Published = {
  descriptor: Descriptor;
  pins: readonly Pin[];
  catalogs: Matrix<string>;
  assets: ReadonlyMap<string, Buffer>;
};

// Recreate from an approved Source after process boundaries. A JSON copy cannot
// supply its own approval to pack, plan or publish.
function checked(input: Descriptor) {
  check(issued.has(input), "unapproved release descriptor");
  return input;
}

function entry<T>(matrix: Matrix<T>, platform: Platform) {
  const value = matrix.get(platform);
  check(matrix.size === PLATFORMS.length && value !== undefined, "incomplete matrix");
  return value;
}

export function packMatrix(input: Descriptor, roots: Matrix<string>, out: string) {
  const { channel, version, commit } = checked(input);
  return PLATFORMS.map(platform => packTree(entry(roots, platform), out, { platform, channel, version, commit }));
}

// Copy fields in wire order. Do not depend on input object keys or on worker completion order.
function orderedPins(d: Descriptor, pins: readonly Pin[]) {
  check(pins.length === PLATFORMS.length, "expected four pins");
  return PLATFORMS.map(platform => {
    const p = pins.find(pin => pin.platform === platform);
    check(p && p.version === d.version && p.commit === d.commit && p.channel === d.channel, "mixed release pins");
    return { channel: d.channel, version: d.version, commit: d.commit, platform, sha256: p.sha256 };
  });
}

function verifyFiles(out: string, d: Descriptor, policies: Matrix<Policy>) {
  verifyMatrix(out, d.branch, d.commit, d.version, platform => entry(policies, platform));
}

// Synthetic, append-only history. Epoch is the publication number. A real authority
// needs independent durable state for pauses, revocations, rotation and recovery.
export class MemoryPublisher {
  #published = new Map<string, Published>();

  head(channel: Channel) {
    return [...this.#published.values()].reverse().find(r => r.descriptor.channel === channel)?.descriptor;
  }

  assets(tag: string) {
    const copy = new Map<string, Buffer>();
    for (const [name, bytes] of this.#published.get(tag)?.assets ?? []) copy.set(name, Buffer.from(bytes));
    return copy;
  }

  // Validate all four pairs before returning bytes for the independent test signer.
  plan(out: string, input: Descriptor, pins: readonly Pin[], expiresAt: number, now: number) {
    const d = checked(input);
    const ordered = orderedPins(d, pins);
    check(!this.#published.has(d.tag), "tag already published");
    const previous = this.head(d.channel);
    if (previous) {
      const [, date, serial] = d.version.split(".");
      const [, oldDate, oldSerial] = previous.version.split(".");
      check(date > oldDate || (date === oldDate && Number(serial) > Number(oldSerial)), "channel version regression");
    }
    check(Number.isSafeInteger(now) && Number.isSafeInteger(expiresAt) && expiresAt > now, "invalid catalog lifetime");
    const heads: Policy["heads"] = {};
    for (const c of ["latest", "next"] as const) {
      const version = c === d.channel ? d.version : this.head(c)?.version;
      if (version) heads[c] = version;
    }
    const policies = new Map<Platform, Policy>();
    const payloads = new Map<Platform, string>();
    const epoch = this.#published.size + 1;
    for (const [i, pin] of ordered.entries()) {
      const releases = [...this.#published.values()].map(r => r.pins[i]);
      releases.push(pin);
      const policy = validatePolicy({ repository: REPOSITORY, heads, releases }, pin.platform);
      policies.set(pin.platform, policy);
      const payload = JSON.stringify({ ...policy, epoch, expiresAt });
      check(Buffer.byteLength(payload) <= LIMITS.policy, "catalog too large");
      payloads.set(pin.platform, payload);
    }
    verifyFiles(out, d, policies);
    return payloads;
  }

  // The anchors are an explicit, separate input. Never take a key from a signed asset.
  publish(out: string, input: Descriptor, anchors: Matrix<Anchor>, envelopes: Matrix<Envelope>,
    now: number, interruptAfter?: number) {
    const d = checked(input);
    check(Number.isSafeInteger(now), "invalid clock");
    const previous = this.#published.get(d.tag);
    const policies = new Map<Platform, Policy>();
    const payloads = new Map<Platform, string>();
    const pins: Pin[] = [];
    for (const platform of PLATFORMS) {
      const envelope = entry(envelopes, platform);
      const policy = authenticateCatalog(entry(anchors, platform), envelope, platform, now);
      const pin = selectPin(policy, d.channel);
      check(pin.version === d.version && pin.commit === d.commit, "unexpected matrix head");
      policies.set(platform, policy);
      payloads.set(platform, envelope.payload);
      pins.push(pin);
    }
    const { epoch, expiresAt } = JSON.parse(entry(payloads, PLATFORMS[0]));
    check(epoch === this.#published.size + (previous ? 0 : 1), "stale or skipped epoch");
    const expected = previous?.catalogs ?? this.plan(out, d, pins, expiresAt, now);
    for (const platform of PLATFORMS) {
      check(entry(payloads, platform) === entry(expected, platform), "catalog differs from release history");
    }
    if (previous) verifyFiles(out, d, policies);

    // Stage private copies. Bind the bytes actually retained, even if disk files changed after verification.
    const staged = new Map<string, Buffer>();
    const read = (name: string) => {
      const path = join(out, name);
      const info = lstatSync(path);
      check(info.isFile() && info.size <= 8 * 1024 ** 2, "simulation asset limit");
      const bytes = readFileSync(path);
      staged.set(name, bytes);
      check(staged.size !== interruptAfter, "simulated publication interruption");
      return bytes;
    };
    for (const pin of pins) {
      const manifest = validateManifest(read(stem(pin) + ".json"), pin);
      const payload = read(stem(pin) + ".bin");
      check(payload.length === manifest.bytes && digest(payload) === manifest.sha256, "staging digest mismatch");
    }
    if (previous) return "unchanged";
    this.#published.set(d.tag, { descriptor: d, pins, catalogs: payloads, assets: staged });
    return "published";
  }
}
