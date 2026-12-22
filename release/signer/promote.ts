// Phase 2 of 2 (stable channel only): promote the verified pre-release to stable
// and latest, but ONLY if it is still the stable head: a published release of the
// latest channel with a HIGHER generation refuses the promotion ("a newer release
// already exists"). After the edit (attempted once, its answer never trusted),
// the result is CONFIRMED by GET /releases/latest (same tag, draft false,
// prerelease false). States, written to $GITHUB_OUTPUT as promotion=<state>:
//   confirmed     exit 0   observed as the latest release
//   not-promoted  exit 1   observed: another release is latest, or still pre-release
//   refused       exit 1   not the stable head (or not this run's release); nothing edited
//   unknown       exit 3   the state could not be read: check by hand
//   bun --no-install --no-env-file --config=/dev/null release/signer/promote.ts
// with RELEASE_VERSION, RELEASE_COMMIT and EXPECTED_EPOCH.
import { appendFileSync, readFileSync } from "node:fs";
import { check, type Anchor, type Platform } from "../../src/distribution/artifact.js";
import { listReleases, request, write, type Api } from "./github.js";
import { predecessorOf } from "./prepare.js";
import { PLATFORMS } from "./release-tools.js";

export type Promotion = { state: "confirmed" | "not-promoted" | "refused" | "unknown"; reason: string };
type Latest = { tag_name: string; draft: boolean; prerelease: boolean };

async function readLatest(api: Api): Promise<Latest | null> {
  try {
    const r = await request({ ...api, attempts: 1 }, "/releases/latest");
    return r.status === 200 ? await r.json() as Latest : null;
  } catch {
    return null;
  }
}

// Promotes `tag` only if (1) its tag ref points at `commit` (an "unknown" publication
// whose tag points elsewhere is never promoted), (2) it is the stable head at
// generation `epoch`. /releases/latest is read before acting (already promoted =
// confirmed, no edit) and after (confirmation).
export async function promote(api: Api, anchor: Anchor, tag: string, commit: string, epoch: number,
  platforms: readonly Platform[] = PLATFORMS): Promise<Promotion> {
  check(/^[0-9a-f]{40}$/.test(commit), "invalid commit");
  const ref = await request(api, `/git/ref/tags/${encodeURIComponent(tag)}`);
  if (ref.status !== 200) return { state: "refused", reason: `tag ${tag} could not be read (HTTP ${ref.status}): not promoted` };
  const target = (await ref.json() as { object?: { sha?: string } }).object?.sha;
  if (target !== commit) return { state: "refused", reason: `tag ${tag} points at ${target}, expected ${commit}: not promoted` };
  const releases = await listReleases(api);
  const ours = releases.find(r => r.tag === tag && !r.draft);
  if (!ours) return { state: "refused", reason: `${tag} is not a published release` };
  const head = await predecessorOf(api, anchor, platforms, "latest", releases);
  if (!head || head.tag !== tag || head.epoch !== epoch) {
    const newer = head && head.epoch > epoch;
    return { state: "refused", reason: newer
      ? `a newer stable release already exists (${head.tag}, generation ${head.epoch}): ${tag} is not promoted`
      : `${tag} is not the stable head at generation ${epoch} (head: ${head ? `${head.tag}@${head.epoch}` : "none"})` };
  }
  const before = await readLatest(api);
  if (before && before.tag_name === tag && !before.draft && !before.prerelease) {
    return { state: "confirmed", reason: `${tag} was already the latest release (no edit)` };
  }
  const edit = await write(api, `/releases/${ours.id}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prerelease: false, make_latest: "true" }),
  });
  const why = "uncertain" in edit ? `edit uncertain (${edit.uncertain})` : `edit answered HTTP ${edit.status}`;
  const pause = api.pause ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  let lastValid: string | null = null;
  let failedAfterValid = 0;
  for (let i = 0; i < 3; i++) {
    if (i) await pause(i === 1 ? 1000 : 3000);
    const latest = await readLatest(api);
    if (!latest) {
      if (lastValid) failedAfterValid++;
      continue;
    }
    if (latest.tag_name === tag && latest.draft === false && latest.prerelease === false) {
      return { state: "confirmed", reason: `${tag} observed as the latest release (${why})` };
    }
    lastValid = `latest is ${latest.tag_name} (draft=${latest.draft}, prerelease=${latest.prerelease})`;
    failedAfterValid = 0;
  }
  if (!lastValid) return { state: "unknown", reason: `${why}; /releases/latest could not be read` };
  if (failedAfterValid) {
    return { state: "unknown", reason: `${why}; última leitura válida: ${lastValid}; as ${failedAfterValid} leituras seguintes falharam` };
  }
  return { state: "not-promoted", reason: `${why}; ${lastValid}` };
}

export const EXIT: Record<Promotion["state"], number> = { confirmed: 0, "not-promoted": 1, refused: 1, unknown: 3 };

if (import.meta.main) {
  const api: Api = { repo: process.env.GITHUB_REPOSITORY!, http: fetch, token: process.env.GH_TOKEN };
  const anchor: Anchor = JSON.parse(readFileSync("release/trust-anchor.json", "utf8"));
  const tag = "v" + process.env.RELEASE_VERSION;
  const commit = process.env.RELEASE_COMMIT ?? "";
  const epoch = Number(process.env.EXPECTED_EPOCH);
  check(/^v3\.\d{6}\.[1-9]\d{0,7}$/.test(tag) && /^[0-9a-f]{40}$/.test(commit) && Number.isSafeInteger(epoch) && epoch > 0,
    "invalid release, commit or generation");
  let result: Promotion;
  try {
    result = await promote(api, anchor, tag, commit, epoch);
  } catch (cause) {
    result = { state: "unknown", reason: String((cause as Error)?.message ?? cause) };
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `promotion=${result.state}\n`);
  console.log(JSON.stringify(result));
  if (result.state !== "confirmed") console.error(`promote: ${result.state}: ${result.reason}`);
  process.exit(EXIT[result.state]);
}
