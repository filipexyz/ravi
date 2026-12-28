// Publication of one release (token only, never the key). Phase 1 of 2: the
// release is ALWAYS created as a draft pre-release, never marked latest, and is
// worked on ONLY by the id the creation returned. It never completes a draft it
// did not create: any release or draft with this tag before the creation aborts.
//
//   bun --no-install --no-env-file --config=/dev/null release/signer/publish.ts <tag> <commit> <asset>...
//
// Every WRITE (create, upload, publish) is attempted once. An uncertain answer
// (network error, timeout, 5xx, 429) never kills the script: the remote state is
// re-read (3 times, pauses 1 s and 3 s) and decides the outcome:
//   published        draft=false, pre-release, exactly the expected assets with the
//                    expected sizes/digests, and the tag points at <commit>  exit 0
//   draft-preserved  the draft is intact and unpublished: re-run the whole workflow
//                    (the orphan draft is deleted after signing)             exit 1
//   nothing-created  no release exists: re-run                               exit 1
//   refused          a release or draft with this tag existed before creation,
//                    or the tag already points at another commit             exit 1
//   unknown          anything else: check by hand (runbook "Publicação incerta") exit 3
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { createHash } from "node:crypto";
import { check } from "../../src/distribution/artifact.js";
import { listReleases, request, write, type Api } from "./github.js";

export type Outcome = { state: "published" | "draft-preserved" | "nothing-created" | "refused" | "unknown"; reason: string };
export type Asset = { name: string; data: Uint8Array };
type RemoteAsset = { name: string; size: number; digest?: string | null };
type RemoteRelease = { id: number; tag_name: string; draft: boolean; prerelease: boolean; assets: RemoteAsset[] };

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

export function assetsMatch(remote: RemoteAsset[], expected: Asset[]) {
  if (remote.length !== expected.length) return false;
  const byName = new Map(remote.map(a => [a.name, a]));
  return expected.every(e => {
    const r = byName.get(e.name);
    return r && r.size === e.data.length && (!r.digest || r.digest === `sha256:${sha(e.data)}`);
  });
}

async function readOnce(api: Api, path: string): Promise<{ status: number; body: any } | null> {
  try {
    const r = await request({ ...api, attempts: 1 }, path);
    return { status: r.status, body: r.status === 200 ? await r.json() : null };
  } catch {
    return null;
  }
}

// Decide from the remote state of release `id` (null: find by tag in the listing).
export async function reconcile(api: Api, tag: string, commit: string, id: number | null, expected: Asset[],
  why: string): Promise<Outcome> {
  const pause = api.pause ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  for (let i = 0; i < 3; i++) {
    if (i) await pause(i === 1 ? 1000 : 3000);
    let release: RemoteRelease | null = null;
    if (id === null) {
      let listed;
      try { listed = await listReleases({ ...api, attempts: 1 }); } catch { continue; }
      const same = listed.filter(r => r.tag === tag);
      if (same.length === 0) return { state: "nothing-created", reason: `${why}; no release ${tag} exists` };
      if (same.length > 1) return { state: "unknown", reason: `${why}; ${same.length} releases carry ${tag}` };
      id = same[0].id;
    }
    const read = await readOnce(api, `/releases/${id}`);
    if (!read) continue;
    if (read.status === 404) return { state: "unknown", reason: `${why}; release ${id} not found` };
    if (read.status !== 200) continue;
    release = read.body as RemoteRelease;
    const intact = release.tag_name === tag && assetsMatch(release.assets ?? [], expected);
    if (release.draft === true && release.tag_name === tag) {
      return { state: "draft-preserved", reason: `${why}; draft ${tag} kept unpublished (${intact ? "assets intact" : "assets incomplete"}): re-run the workflow` };
    }
    if (release.draft === false && release.prerelease === true && intact) {
      const ref = await readOnce(api, `/git/ref/tags/${encodeURIComponent(tag)}`);
      if (!ref || ref.status !== 200) continue;
      const target = ref.body?.object?.sha;
      if (target === commit) return { state: "published", reason: `${tag} published at ${commit} with ${expected.length} assets` };
      return { state: "unknown", reason: `${why}; tag ${tag} points at ${target}, expected ${commit}` };
    }
    return { state: "unknown", reason: `${why}; ${tag} is draft=${release.draft} prerelease=${release.prerelease}, assets ${intact ? "match" : "differ"}` };
  }
  return { state: "unknown", reason: `${why}; the remote state could not be read` };
}

// Any exception (listing or tag read failing after retries, a malformed answer) is
// reported as UNKNOWN with its cause: never as success, never silently.
export async function publishRelease(api: Api, tag: string, commit: string, expected: Asset[], body: string): Promise<Outcome> {
  try {
    return await publishSteps(api, tag, commit, expected, body);
  } catch (cause) {
    return { state: "unknown", reason: `publish stopped: ${(cause as Error)?.message ?? cause}` };
  }
}

async function publishSteps(api: Api, tag: string, commit: string, expected: Asset[], body: string): Promise<Outcome> {
  check(/^v3\.\d{6}\.[1-9]\d{0,7}$/.test(tag) && /^[0-9a-f]{40}$/.test(commit), "invalid tag or commit");
  check(new Set(expected.map(a => a.name)).size === expected.length, "duplicate asset names");
  const before = await listReleases(api);
  if (before.some(r => r.tag === tag)) {
    return { state: "refused", reason: `a release or draft of ${tag} exists before creation: never completed, refusing` };
  }
  const ref = await request(api, `/git/ref/tags/${encodeURIComponent(tag)}`);
  if (ref.status !== 200 && ref.status !== 404) return { state: "unknown", reason: `reading tag ${tag} answered HTTP ${ref.status} before creation: nothing written` };
  if (ref.status === 200) {
    const target = (await ref.json() as { object?: { sha?: string } }).object?.sha;
    if (target !== commit) return { state: "refused", reason: `tag ${tag} already points at ${target}, not ${commit}` };
  }
  const created = await write(api, "/releases", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tag_name: tag, target_commitish: commit, name: tag, body, draft: true, prerelease: true,
      make_latest: "false", generate_release_notes: true }),
  });
  if ("uncertain" in created) return reconcile(api, tag, commit, null, expected, `create uncertain (${created.uncertain})`);
  // A definite refusal still re-reads: it describes this attempt, not the remote state.
  if (created.status !== 201) return reconcile(api, tag, commit, null, expected, `create answered HTTP ${created.status}`);
  const release = (created.body ?? {}) as { id?: number; tag_name?: string; draft?: boolean; upload_url?: string };
  if (!Number.isSafeInteger(release.id) || release.tag_name !== tag || release.draft !== true) {
    return { state: "unknown", reason: `create answered 201 with an unreadable or unexpected body: a draft of ${tag} may exist` };
  }
  const id = release.id as number;
  // The upload URL must be exactly this repository and this release id.
  const uploadBase = String(release.upload_url).replace(/\{\?name,label\}$/, "");
  const expectedUpload = `https://uploads.github.com/repos/${api.repo}/releases/${id}/assets`;
  if (uploadBase !== expectedUpload) {
    return { state: "unknown", reason: `upload url ${uploadBase} is not ${expectedUpload}: draft ${id} of ${tag} left unpublished` };
  }
  for (const asset of expected) {
    const up = await write(api, `${uploadBase}?name=${encodeURIComponent(asset.name)}`, {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: asset.data,
    });
    if ("uncertain" in up || up.status !== 201) {
      return reconcile(api, tag, commit, id, expected, `upload of ${asset.name} ${"uncertain" in up ? `uncertain (${up.uncertain})` : `answered HTTP ${up.status}`}`);
    }
  }
  const draft = await readOnce(api, `/releases/${id}`);
  if (!draft || draft.status !== 200 || !assetsMatch((draft.body as RemoteRelease).assets ?? [], expected)) {
    return reconcile(api, tag, commit, id, expected, "the draft asset set does not match this build");
  }
  const patch = await write(api, `/releases/${id}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ draft: false }),
  });
  const why = "uncertain" in patch ? `publish uncertain (${patch.uncertain})` : `publish answered HTTP ${patch.status}`;
  return reconcile(api, tag, commit, id, expected, why);
}

export const EXIT: Record<Outcome["state"], number> = { published: 0, "draft-preserved": 1, "nothing-created": 1, refused: 1, unknown: 3 };

if (import.meta.main) {
  const [tag, commit, ...files] = process.argv.slice(2);
  const api: Api = { repo: process.env.GITHUB_REPOSITORY!, http: fetch, token: process.env.GH_TOKEN };
  const assets = files.map(f => ({ name: basename(f), data: readFileSync(f) }));
  const body = `Ravi ${tag} (commit ${commit}). Signed catalogs and packages published by the release workflow.\n\n` +
    `Signer code: digest ${process.env.SIGNER_DIGEST ?? "?"}, last change ${process.env.SIGNER_COMMIT ?? "?"} ` +
    "(recorded for reference; the comparison base is the plan summary of the approved run).";
  const outcome = await publishRelease(api, tag, commit, assets, body);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `publish=${outcome.state}\n`);
  console.log(JSON.stringify(outcome));
  if (outcome.state !== "published") console.error(`publish: ${outcome.state}: ${outcome.reason}`);
  process.exit(EXIT[outcome.state]);
}
