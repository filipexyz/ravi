// Release signing library (PRODUCTION). Runs from the checkout of `main` (the
// dispatch ref), never from the commit being released: that commit only enters as
// DATA (packages and manifests). Imports only src/distribution/artifact.ts and
// anchor-fingerprint.ts (builtins only), so the signing job installs nothing and
// runs Bun with --no-install --no-env-file --config=/dev/null.
//
// Guards (named tests + one mutant each in src/distribution/release-sign.test.ts):
// key absent / not Ed25519 / outside Actions without --lab; masking only inside
// Actions; key removed from the env; exact asset set; manifest pin and payload hash
// recomputed; provenance report covering exactly the expected files with matching
// hashes; generation = predecessor + 1 from an authenticated predecessor; validity
// inside 1..90 days; final envelope bytes under 90% of the consumer's file limit.
import { createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { anchorFingerprint } from "../../src/distribution/anchor-fingerprint.js";
import {
  authenticateCatalog, branchFor, check, digest, LIMITS, REPOSITORY, stem, validateAnchor, validateManifest,
  validatePolicy, type Anchor, type Catalog, type Channel, type Envelope, type Pin, type Platform,
} from "../../src/distribution/artifact.js";

export const PLATFORMS: readonly Platform[] = ["darwin-arm64", "darwin-x64", "linux-arm64-gnu", "linux-x64-gnu"];
export const TOOLS = ["ravi-bootstrap.js", "ravi-stage-from-dir.js"] as const;
export const VALIDITY = { minDays: 1, maxDays: 90, defaultDays: 90, renewBeforeDays: 21 } as const;
export const ENVELOPE_BUDGET = Math.floor(LIMITS.policy * 0.9);
export const KEY_ENV = "RELEASE_SIGNING_KEY";
export const fingerprint = (publicKey: string) => anchorFingerprint({ publicKey });
export const sha256File = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

export type Emit = (line: string) => void;

// Reads the private key from the environment and removes it from process.env
// (no child process inherits it). Inside GitHub Actions every key line is
// registered with the runner's masking BEFORE anything else is written; outside
// Actions nothing is emitted and the signer refuses to run unless `lab` is set.
export function loadSigningKey(env: NodeJS.ProcessEnv, emit: Emit, lab = false): { key: KeyObject; publicKey: string } {
  const pem = env[KEY_ENV];
  delete env[KEY_ENV];
  check(typeof pem === "string" && pem.trim().length > 0, "signing key absent");
  const actions = env.GITHUB_ACTIONS === "true";
  check(actions || lab, "outside GitHub Actions the signer only runs with --lab (test keys)");
  if (actions) {
    for (const line of pem.split(/\r?\n/)) {
      const value = line.trim();
      if (value && !value.startsWith("-----")) emit(`::add-mask::${value}`);
    }
  }
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: "pem" });
  } catch {
    check(false, "signing key unreadable");
  }
  check(key.asymmetricKeyType === "ed25519", "signing key is not Ed25519");
  return { key, publicKey: publicHex(createPublicKey(key)) };
}

export function publicHex(key: KeyObject): string {
  const der = key.export({ type: "spki", format: "der" });
  return Buffer.from(der.subarray(der.length - 32)).toString("hex");
}

export type Built = { pin: Pin; manifestPath: string; payloadPath: string };
export type Identity = { channel: Channel; version: string; commit: string };

export const packageNames = (identity: Identity, platforms: readonly Platform[]) =>
  platforms.flatMap(platform => [stem({ ...identity, platform }) + ".json", stem({ ...identity, platform }) + ".bin.gz"]);

// The package directory must hold EXACTLY one manifest + gzip payload per platform;
// each manifest matches the release identity and the payload decompresses to the
// bytes and hash it declares.
export function verifyArtifacts(dir: string, identity: Identity, platforms: readonly Platform[]): Built[] {
  check(/^[0-9a-f]{40}$/.test(identity.commit), "invalid commit");
  const expected = new Set(packageNames(identity, platforms));
  const present = readdirSync(dir).filter(name => !name.startsWith("."));
  for (const name of present) check(expected.has(name), `unexpected asset ${name}`);
  for (const name of expected) check(present.includes(name), `missing asset ${name}`);
  return platforms.map(platform => {
    const base = stem({ ...identity, platform });
    const manifestPath = join(dir, base + ".json");
    const payloadPath = join(dir, base + ".bin.gz");
    const raw = readFileSync(manifestPath);
    const pin: Pin = { ...identity, platform, sha256: digest(raw) };
    const manifest = validateManifest(raw, pin);
    check(manifest.branch === branchFor(identity.channel), "manifest branch does not match the channel");
    const payload = gunzipSync(readFileSync(payloadPath), { maxOutputLength: manifest.bytes + 1 });
    check(payload.length === manifest.bytes && digest(payload) === manifest.sha256, `payload hash mismatch for ${platform}`);
    return { pin, manifestPath, payloadPath };
  });
}

// The provenance report is written by the preparation step (which has the token,
// not the key) after `gh attestation verify` passed for each file. The signer
// (key, no token) accepts it only if it names EXACTLY the expected files and each
// hash equals the file it is about to sign over.
export type ProvenanceReport = { verifier: string; files: Record<string, string> };
export function requireProvenance(report: ProvenanceReport | null, files: string[]) {
  check(report && typeof report.files === "object", "no provenance report: refusing to sign");
  const names = files.map(f => f.slice(f.lastIndexOf("/") + 1));
  const reported = Object.keys(report.files);
  for (const name of reported) check(names.includes(name), `provenance report names an unexpected file ${name}`);
  for (const file of files) {
    const name = file.slice(file.lastIndexOf("/") + 1);
    check(report.files[name] === sha256File(file), `provenance not verified for ${name}`);
  }
}

// The new catalog sits exactly one generation above its predecessor, which must
// authenticate under the SAME key anchor; it keeps the other channel's head and the
// releases the predecessor authorized, and adds this release. Without predecessor
// the chain starts at the anchor floor.
export function nextCatalog(anchor: Anchor, previous: Envelope | null, pin: Pin, now: number, validityDays: number): Catalog {
  check(Number.isInteger(validityDays) && validityDays >= VALIDITY.minDays && validityDays <= VALIDITY.maxDays,
    "validity outside the policy window");
  validateAnchor(anchor);
  check(anchor.catalogSha256 === undefined, "production anchor must be a key anchor");
  const base = previous ? authenticateCatalog(anchor, previous, pin.platform, 0) : null;
  const epoch = base ? base.epoch + 1 : anchor.epoch;
  check(!base || !base.releases.some(p => p.version === pin.version), "version already released");
  const catalog: Catalog = {
    repository: REPOSITORY,
    heads: { ...(base?.heads ?? {}), [pin.channel]: pin.version },
    releases: [...(base?.releases ?? []), pin],
    epoch,
    expiresAt: now + validityDays * 24 * 3600 * 1000,
  };
  validatePolicy(catalog, pin.platform);
  requireMonotonic(base, catalog);
  return catalog;
}

export function requireMonotonic(previous: Catalog | null, next: Catalog) {
  check(previous === null || next.epoch === previous.epoch + 1, "generation is not previous + 1");
}

export function signCatalog(catalog: Catalog, key: KeyObject): Envelope {
  const payload = JSON.stringify(catalog);
  return { payload, signature: sign(null, Buffer.from(payload, "utf8"), key).toString("hex") };
}

// The bytes the client will store and re-read (readOperatorFile caps the FILE at
// LIMITS.policy): the envelope with its escapes plus the final LF. Refused above
// 90% of that limit, before anything is published.
export function envelopeFile(envelope: Envelope): Buffer {
  const bytes = Buffer.from(JSON.stringify(envelope) + "\n", "utf8");
  check(bytes.length <= ENVELOPE_BUDGET,
    `catalog file of ${bytes.length} bytes exceeds 90% of the client limit (${LIMITS.policy}); prune old pins first`);
  return bytes;
}

export const catalogName = (channel: Channel, platform: Platform) => `ravi-${channel}-catalog-${platform}.json`;
