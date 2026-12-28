// Steps of the signing job that hold the TOKEN, never the key (the job has
// contents:write, needed only by --clean-draft and the publisher).
//   --prepare <work>: READ-ONLY on GitHub. Refuse a version already published and a
//     draft of another version; verify the attestation of the 10 expected files;
//     choose the predecessor; write the expected identity and generation to
//     $GITHUB_OUTPUT BEFORE any remote write of this run (so a later failure can
//     still be verified and alerted).
//   --cas <work>: right before publishing, choose the predecessor again and stop
//     if it differs from the one the catalogs were signed against.
//   --clean-draft: after the signature and its size checks, delete an orphan draft
//     of THIS version (never resumed); refuse a draft of another version.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, type Anchor, type Channel, type Platform } from "../../src/distribution/artifact.js";
import { fetchListedCatalog, listReleases, request, type Api, type ListedRelease } from "./github.js";
import { samePredecessor, selectPredecessor, type Predecessor } from "./predecessor.js";
import { PLATFORMS, sha256File } from "./release-tools.js";

export async function predecessorOf(api: Api, anchor: Anchor, platforms: readonly Platform[], only?: Channel,
  listed?: ListedRelease[]): Promise<Predecessor | null> {
  const releases = listed ?? await listReleases(api);
  const byTag = new Map(releases.map(r => [r.tag, r]));
  return selectPredecessor(anchor, releases, platforms, (tag, asset) => fetchListedCatalog(api, byTag.get(tag)!, asset), only);
}

// Read-only checks of the release list.
export function refuseConflicts(releases: ListedRelease[], tag: string) {
  check(!releases.some(r => r.tag === tag && !r.draft), `${tag} is already published: re-run only the 'verify' job (release/signer/verify-published.ts)`);
  for (const r of releases.filter(r => r.draft && /^v3\./.test(r.tag))) {
    check(r.tag === tag, `a draft of another version (${r.tag}) exists: resolve it before releasing ${tag}`);
  }
}

export async function cleanOrphanDraft(api: Api, tag: string) {
  const releases = await listReleases(api);
  refuseConflicts(releases, tag);
  for (const r of releases.filter(r => r.draft && r.tag === tag)) {
    const del = await request(api, `/releases/${r.id}`, { method: "DELETE" });
    check(del.status === 204 || del.status === 404, `could not delete the orphan draft of ${tag} (HTTP ${del.status})`);
  }
}

export const expectedEpoch = (anchor: Anchor, previous: Predecessor | null) => previous ? previous.epoch + 1 : anchor.epoch;

// Public lines the Prepare step PRINTS to its log (stable format, quoted by the
// runbook section 5 and by the alert): the manual verification needs them when the
// job outputs are lost. GITHUB_OUTPUT itself is not shown in a normal log.
export const TOOL_SHA_LABEL = "tool-sha256";
export const TOOLS_FOR_LOG = ["ravi-bootstrap.js", "ravi-stage-from-dir.js"] as const;
export function prepareLogLines(epoch: number, report: Record<string, string>): string[] {
  return [`expected-epoch ${epoch}`, ...TOOLS_FOR_LOG.map(name => {
    check(/^[0-9a-f]{64}$/.test(report[name] ?? ""), `no attested sha256 for ${name}`);
    return `${TOOL_SHA_LABEL} ${name} ${report[name]}`;
  })];
}

if (import.meta.main) {
  const [mode, dir] = process.argv.slice(2);
  check((mode === "--prepare" || mode === "--cas" || mode === "--clean-draft") && (dir || mode === "--clean-draft"),
    "usage: prepare.ts --prepare|--cas <work dir> | --clean-draft");
  const api: Api = { repo: process.env.GITHUB_REPOSITORY!, http: fetch, token: process.env.GH_TOKEN };
  const anchor: Anchor = JSON.parse(readFileSync("release/trust-anchor.json", "utf8"));
  const tag = "v" + process.env.RELEASE_VERSION;
  check(/^v3\.\d{6}\.[1-9]\d{0,7}$/.test(tag), "invalid version");
  if (mode === "--prepare") {
    const releases = await listReleases(api);
    refuseConflicts(releases, tag);
    // Provenance: every file signed over or published must carry an attestation of
    // this workflow, from main, at this dispatch commit, on a GitHub-hosted runner.
    const files = ["packages", "tools"].flatMap(sub => readdirSync(join(dir, sub)).map(name => join(dir, sub, name)));
    check(files.length === 2 * PLATFORMS.length + 2, `expected ${2 * PLATFORMS.length + 2} files to attest, got ${files.length}`);
    const report: Record<string, string> = {};
    for (const file of files) {
      const r = spawnSync("gh", ["attestation", "verify", file, "--repo", api.repo,
        "--signer-workflow", `${api.repo}/.github/workflows/release-signed.yml`,
        "--source-ref", "refs/heads/main", "--source-digest", process.env.GITHUB_SHA!,
        "--deny-self-hosted-runners"], { encoding: "utf8", timeout: 180_000 });
      check(r.status === 0, `attestation not verified for ${file.slice(file.lastIndexOf("/") + 1)}`);
      report[file.slice(file.lastIndexOf("/") + 1)] = sha256File(file);
    }
    mkdirSync(join(dir, "previous"), { recursive: true });
    const previous = await predecessorOf(api, anchor, PLATFORMS, undefined, releases);
    for (const [asset, envelope] of Object.entries(previous?.catalogs ?? {})) {
      writeFileSync(join(dir, "previous", asset), JSON.stringify(envelope));
    }
    writeFileSync(join(dir, "provenance.json"), JSON.stringify({ verifier: "gh attestation verify", files: report }));
    writeFileSync(join(dir, "predecessor.json"), JSON.stringify(previous && { ...previous, catalogs: undefined }));
    const epoch = expectedEpoch(anchor, previous);
    for (const line of prepareLogLines(epoch, report)) console.log(line);
    // Before any remote write of this run: the expected identity and generation.
    appendFileSync(process.env.GITHUB_OUTPUT!, `tag=${tag}\nversion=${process.env.RELEASE_VERSION}\ncommit=${process.env.RELEASE_COMMIT}\nepoch=${epoch}\n` +
      `bootstrap_sha256=${report["ravi-bootstrap.js"]}\nstage_sha256=${report["ravi-stage-from-dir.js"]}\n`);
    console.log(JSON.stringify({ predecessor: previous ? { tag: previous.tag, epoch: previous.epoch } : null, epoch }));
  } else if (mode === "--cas") {
    const signed = JSON.parse(readFileSync(join(dir, "predecessor.json"), "utf8"));
    const now = await predecessorOf(api, anchor, PLATFORMS);
    check(samePredecessor(signed, now && { ...now, catalogs: {} }), "the published chain moved since signing: stopping before publishing");
    console.log(JSON.stringify({ cas: "ok", predecessor: now ? now.tag : null }));
  } else {
    await cleanOrphanDraft(api, tag);
    console.log(JSON.stringify({ cleanDraft: "ok" }));
  }
}
