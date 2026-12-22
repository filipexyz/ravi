// Post-publication check, run with NO credential: downloads the published release
// like a client (the consumer's own transport: github.com hosts only, redirect
// limit, timeout, size limit) and runs the consumer path: catalog authenticated by
// the key anchor; the pin the CHANNEL HEAD selects (no version given) must be the
// expected version and commit at the expected generation; then ReleaseStore.stage
// (manifest pinned, gzip payload hashed while decompressing, unpack, verifyTree,
// offline dependency check) in a throwaway state directory.
//
//   bun --no-install --no-env-file --config=/dev/null release/signer/verify-published.ts --anchor <file>
// with RELEASE_CHANNEL, RELEASE_VERSION, RELEASE_COMMIT, EXPECTED_EPOCH, BOOTSTRAP_SHA256 and
// STAGE_SHA256 (the attested hashes of the two tools, output by Prepare).
// A failure here means: stop installations and publish a corrective release.
// Marking the GitHub release as pre-release does NOT revoke anything for clients.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authenticateCatalog, channelName, check, LIMITS, REPOSITORY, selectPin, type Anchor, type Channel, type Envelope,
  type Platform,
} from "../../src/distribution/artifact.js";
import { receive, ReleaseStore } from "../../src/distribution/releases.js";
import { catalogName, PLATFORMS } from "./release-tools.js";

type Get = (url: string, init: RequestInit) => Promise<Response>;
export type Expected = { channel: Channel; version: string; commit: string; epoch: number };

// Files the consumer path does not check by itself (the two offline tools and the
// distributed anchor): downloaded and compared byte-for-byte by sha256.
export type ExtraAsset = { name: string; sha256: string };
export const EXTRA_LIMIT = 64 * 1024 * 1024;

// The three extra assets of a release and where each expected sha256 comes from:
// the two tools from the attested hashes (BOOTSTRAP_SHA256, STAGE_SHA256: the
// Prepare outputs, or its "tool-sha256 <name> <hash>" log lines), the anchor from
// the bytes of the anchor of main.
export function extraAssets(env: NodeJS.ProcessEnv, anchorBytes: Uint8Array): ExtraAsset[] {
  return [
    { name: "ravi-bootstrap.js", sha256: env.BOOTSTRAP_SHA256 ?? "" },
    { name: "ravi-stage-from-dir.js", sha256: env.STAGE_SHA256 ?? "" },
    { name: "ravi-trust-anchor.json", sha256: createHash("sha256").update(anchorBytes).digest("hex") },
  ];
}

export async function verifyPublished(anchor: Anchor, expected: Expected, platforms: readonly Platform[] = PLATFORMS,
  get: Get = fetch, now = Date.now(), extras: ExtraAsset[] = []) {
  check(channelName(expected.channel) && /^3\.\d{6}\.[1-9]\d{0,7}$/.test(expected.version) &&
    /^[0-9a-f]{40}$/.test(expected.commit) && Number.isSafeInteger(expected.epoch), "invalid expected release");
  const results = [];
  for (const platform of platforms) {
    check(PLATFORMS.includes(platform), "invalid platform");
    const url = `https://github.com/${REPOSITORY}/releases/download/v${expected.version}/${catalogName(expected.channel, platform)}`;
    const parts: Buffer[] = [];
    await receive(get, url, LIMITS.policy, chunk => parts.push(Buffer.from(chunk)));
    const envelope: Envelope = JSON.parse(Buffer.concat(parts).toString("utf8"));
    const policy = authenticateCatalog(anchor, envelope, platform, now);
    check(policy.epoch === expected.epoch, `${platform}: generation ${policy.epoch}, expected ${expected.epoch}`);
    const pin = selectPin(policy, expected.channel);
    check(pin.version === expected.version && pin.commit === expected.commit,
      `${platform}: the ${expected.channel} head selects ${pin.version}, expected ${expected.version}`);
    const state = mkdtempSync(join(tmpdir(), "ravi-verify-published-"));
    try {
      const staged = await new ReleaseStore(state, policy).stage(pin.sha256, get);
      check(staged.version === expected.version, "staged version differs");
      results.push({ platform, sha256: pin.sha256, epoch: policy.epoch });
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  }
  for (const extra of extras) {
    check(/^[0-9a-f]{64}$/.test(extra.sha256), `invalid expected sha256 for ${extra.name}`);
    const url = `https://github.com/${REPOSITORY}/releases/download/v${expected.version}/${extra.name}`;
    const hash = createHash("sha256");
    await receive(get, url, EXTRA_LIMIT, chunk => hash.update(chunk));
    const got = hash.digest("hex");
    check(got === extra.sha256, `${extra.name}: published sha256 ${got}, expected ${extra.sha256}`);
    results.push({ platform: extra.name, sha256: got, epoch: expected.epoch });
  }
  return results;
}

if (import.meta.main) {
  const i = process.argv.indexOf("--anchor");
  check(i > 0 && process.argv[i + 1], "missing --anchor");
  const anchor = JSON.parse(readFileSync(process.argv[i + 1], "utf8"));
  const expected: Expected = {
    channel: process.env.RELEASE_CHANNEL as Channel,
    version: process.env.RELEASE_VERSION ?? "",
    commit: process.env.RELEASE_COMMIT ?? "",
    epoch: Number(process.env.EXPECTED_EPOCH),
  };
  const extras = extraAssets(process.env, readFileSync(process.argv[i + 1]));
  console.log(JSON.stringify({ verified: await verifyPublished(anchor, expected, PLATFORMS, fetch, Date.now(), extras) }));
}
