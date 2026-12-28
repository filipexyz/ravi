// Key step of the signing job: has RELEASE_SIGNING_KEY, NOT the token. This code
// makes no network call and starts no child process, but the STEP has network (no
// isolation on the runner). The key leaves process.env at the first statement of
// this file, i.e. AFTER the imports are evaluated; the imports come only from the
// main checkout (SIGNER_CHECKOUT), every file of which is under CODEOWNERS (test:
// release-signed-workflow.test.ts "signer import closure"). Runs from the main checkout with
//   bun --no-install --no-env-file --config=/dev/null release/signer/sign-release.ts <work dir> [--lab]
// Reads (all written by earlier steps): <work>/packages (the release's packages, as
// DATA), <work>/provenance.json, <work>/predecessor.json and <work>/previous/*.
// Writes <work>/catalogs/* and <work>/signed.json. Identity from the environment
// (validated): RELEASE_CHANNEL, RELEASE_VERSION, RELEASE_COMMIT.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authenticateCatalog, channelName, check, type Anchor, type Channel, type Envelope } from "../../src/distribution/artifact.js";
import {
  catalogName, envelopeFile, fingerprint, loadSigningKey, nextCatalog, PLATFORMS, requireProvenance, signCatalog,
  TOOLS, VALIDITY, verifyArtifacts, type ProvenanceReport,
} from "./release-tools.js";

const lab = process.argv.includes("--lab");
// The key leaves process.env (and is masked inside Actions) before anything else.
const { key, publicKey } = loadSigningKey(process.env, line => process.stdout.write(line + "\n"), lab);

const work = process.argv[2];
check(work && existsSync(work), "usage: sign-release.ts <work dir> [--lab]");
const channel = process.env.RELEASE_CHANNEL as Channel;
const version = process.env.RELEASE_VERSION ?? "";
const commit = process.env.RELEASE_COMMIT ?? "";
check(channelName(channel), "invalid channel");
check(/^3\.\d{6}\.[1-9]\d{0,7}$/.test(version), "invalid version");
check(/^[0-9a-f]{40}$/.test(commit), "invalid commit");

const anchor: Anchor = JSON.parse(readFileSync(lab ? join(work, "trust-anchor.json") : "release/trust-anchor.json", "utf8"));
check(anchor.publicKey === publicKey, `signing key does not match the trust anchor (${fingerprint(publicKey)})`);

const identity = { channel, version, commit };
const built = verifyArtifacts(join(work, "packages"), identity, PLATFORMS);
const tools = TOOLS.map(t => join(work, "tools", t));
const report: ProvenanceReport | null = existsSync(join(work, "provenance.json"))
  ? JSON.parse(readFileSync(join(work, "provenance.json"), "utf8")) : null;
requireProvenance(report, [...built.flatMap(b => [b.manifestPath, b.payloadPath]), ...tools]);

const predecessor = JSON.parse(readFileSync(join(work, "predecessor.json"), "utf8"));
const validityDays = VALIDITY.defaultDays;
const now = Date.now();
mkdirSync(join(work, "catalogs"), { recursive: true });
const results = [];
for (const b of built) {
  let previous: Envelope | null = null;
  if (predecessor) {
    const file = join(work, "previous", catalogName(predecessor.channel, b.pin.platform));
    check(existsSync(file), `predecessor catalog missing for ${b.pin.platform}`);
    previous = JSON.parse(readFileSync(file, "utf8"));
  }
  const catalog = nextCatalog(anchor, previous, b.pin, now, validityDays);
  check(!predecessor || catalog.epoch === predecessor.epoch + 1, "generation does not follow the chosen predecessor");
  const envelope = signCatalog(catalog, key);
  authenticateCatalog(anchor, envelope, b.pin.platform, now); // the consumer's check, before it leaves
  writeFileSync(join(work, "catalogs", catalogName(channel, b.pin.platform)), envelopeFile(envelope), { mode: 0o644 });
  results.push({ platform: b.pin.platform, epoch: catalog.epoch, sha256: b.pin.sha256 });
}
const epoch = results[0].epoch;
check(results.every(r => r.epoch === epoch), "platforms at different generations");
writeFileSync(join(work, "signed.json"), JSON.stringify({ epoch, predecessor: predecessor?.tag ?? null, expiresAt: now + validityDays * 864e5 }));
console.log(JSON.stringify({ signed: results, fingerprint: fingerprint(publicKey) }));
