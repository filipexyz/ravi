// Chooses the predecessor of a new release: the PUBLISHED release whose signed
// catalogs carry the highest generation under the trust anchor. One rule for every
// caller (preparation, compare-and-swap right before publishing, expiry check).
//
// - Releases with no catalog asset at all are legacy (e.g. v3.260425.2, published
//   before the signed channel) and are IGNORED by explicit rule.
// - A release with SOME but not ALL catalog assets of one channel, with catalogs of
//   both channels, whose catalogs do not authenticate, or whose platforms disagree
//   on the generation STOPS the operation: it is not a state this pipeline produces.
// - Two releases at the same highest generation STOP the operation.
// - A pre-release (not yet promoted, or demoted) COUNTS: clients may have seen it.
// - `only` restricts the candidates to one channel (promotion, expiry check).
// - Any fetch error STOPS the operation (never treated as "no predecessor").
// - No signed release at all: the chain starts at the anchor floor (null).
import { createHash } from "node:crypto";
import { authenticateCatalog, check, type Anchor, type Channel, type Envelope, type Platform } from "../../src/distribution/artifact.js";
import { catalogName } from "./release-tools.js";

export type PublishedRelease = { tag: string; draft: boolean; assets: string[] };
export type FetchCatalog = (tag: string, asset: string) => Promise<Envelope>;
export type Predecessor = {
  tag: string;
  channel: Channel;
  epoch: number;
  catalogs: Record<string, Envelope>;
  digests: Record<string, string>;
};

const TAG = /^v3\.\d{6}\.[1-9]\d{0,7}$/;
const CATALOG = /^ravi-(next|latest)-catalog-/;
export const envelopeDigest = (envelope: Envelope) =>
  createHash("sha256").update(JSON.stringify(envelope)).digest("hex");

export async function selectPredecessor(anchor: Anchor, releases: PublishedRelease[], platforms: readonly Platform[],
  fetchCatalog: FetchCatalog, only?: Channel): Promise<Predecessor | null> {
  let best: Predecessor | null = null;
  let tie = false;
  for (const release of releases) {
    if (release.draft || !TAG.test(release.tag)) continue;
    if (!release.assets.some(a => CATALOG.test(a))) continue; // legacy: no signed catalog
    const complete = (["next", "latest"] as Channel[]).filter(channel =>
      platforms.every(p => release.assets.includes(catalogName(channel, p))));
    const partial = (["next", "latest"] as Channel[]).filter(channel =>
      platforms.some(p => release.assets.includes(catalogName(channel, p))));
    check(complete.length === 1 && partial.length === 1, `release ${release.tag} has an incomplete or mixed catalog set`);
    const channel = complete[0];
    if (only && channel !== only) continue;
    const catalogs: Record<string, Envelope> = {};
    const digests: Record<string, string> = {};
    let epoch: number | null = null;
    for (const platform of platforms) {
      const asset = catalogName(channel, platform);
      const envelope = await fetchCatalog(release.tag, asset);
      let catalog;
      try {
        catalog = authenticateCatalog(anchor, envelope, platform, 0);
      } catch (cause) {
        // Names the release: either it was signed by ANOTHER key (key lost or leaked:
        // runbook section 9, an emergency outside this pipeline) or it is forged by
        // someone with write access (delete that release). Never skipped.
        check(false, `o release ${release.tag} (${asset}) não autentica com a âncora atual: ${(cause as Error).message}. ` +
          "Release forjado: apague esse release (runbook §6). Outra chave: runbook §9 (perda ou vazamento da chave), emergência fora do pipeline");
      }
      check(epoch === null || catalog.epoch === epoch, `release ${release.tag} has platforms at different generations`);
      epoch = catalog.epoch;
      catalogs[asset] = envelope;
      digests[asset] = envelopeDigest(envelope);
    }
    const candidate: Predecessor = { tag: release.tag, channel, epoch: epoch!, catalogs, digests };
    if (!best || candidate.epoch > best.epoch) {
      best = candidate;
      tie = false;
    } else if (candidate.epoch === best.epoch) {
      tie = true;
    }
  }
  check(!tie, "two published releases carry the same highest generation");
  return best;
}

// Compare-and-swap: the predecessor read right before publishing must be the one
// the catalogs were signed against.
export function samePredecessor(a: Predecessor | null, b: Predecessor | null) {
  if (!a || !b) return a === b;
  return a.tag === b.tag && a.epoch === b.epoch && JSON.stringify(a.digests) === JSON.stringify(b.digests);
}
