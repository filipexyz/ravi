// Scheduled check, NO key, run from the checkout of MAIN (anchor and verifier of
// the production ref): for EACH channel, the newest complete signed release of that
// channel must stay valid for at least VALIDITY.renewBeforeDays more days.
// Otherwise the job fails with an alert: cut a release of that channel now (renew
// every 60 days; validity is 90).
import { readFileSync } from "node:fs";
import { authenticateCatalog, check, type Anchor, type Channel, type Platform } from "../../src/distribution/artifact.js";
import type { FetchCatalog, PublishedRelease } from "./predecessor.js";
import { selectPredecessor } from "./predecessor.js";
import { PLATFORMS, VALIDITY } from "./release-tools.js";
import { fetchListedCatalog, listReleases, type Api } from "./github.js";

export function daysLeft(expiresAt: number, now: number) {
  return (expiresAt - now) / 864e5;
}

export const needsRenewal = (left: number) => left < VALIDITY.renewBeforeDays;

export type ChannelExpiry = { channel: Channel; tag: string | null; daysLeft: number | null; ok: boolean };

export async function expiryReport(anchor: Anchor, releases: PublishedRelease[], fetchCatalog: FetchCatalog, now: number,
  platforms: readonly Platform[] = PLATFORMS): Promise<ChannelExpiry[]> {
  const report: ChannelExpiry[] = [];
  for (const channel of ["latest", "next"] as Channel[]) {
    const head = await selectPredecessor(anchor, releases, platforms, fetchCatalog, channel);
    if (!head) {
      report.push({ channel, tag: null, daysLeft: null, ok: true });
      continue;
    }
    const left = Math.min(...platforms.map(platform => {
      const asset = Object.keys(head.catalogs).find(a => a.endsWith(`-${platform}.json`))!;
      return daysLeft(authenticateCatalog(anchor, head.catalogs[asset], platform, 0).expiresAt, now);
    }));
    report.push({ channel, tag: head.tag, daysLeft: left, ok: !needsRenewal(left) });
  }
  check(report.some(r => r.tag), "no signed release published yet");
  return report;
}

if (import.meta.main) {
  const anchor: Anchor = JSON.parse(readFileSync("release/trust-anchor.json", "utf8"));
  const api: Api = { repo: process.env.GITHUB_REPOSITORY!, http: fetch, token: process.env.GH_TOKEN };
  const releases = await listReleases(api);
  const byTag = new Map(releases.map(r => [r.tag, r]));
  const report = await expiryReport(anchor, releases, (tag, asset) => fetchListedCatalog(api, byTag.get(tag)!, asset), Date.now());
  console.log(JSON.stringify(report.map(r => ({ ...r, daysLeft: r.daysLeft === null ? null : Math.floor(r.daysLeft) }))));
  const late = report.filter(r => !r.ok);
  check(late.length === 0, late.map(r => `the ${r.channel} catalog of ${r.tag} expires in ${Math.floor(r.daysLeft!)} days: cut a ${r.channel} release now`).join("; "));
}
