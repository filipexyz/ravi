// `plan` job (token with contents:read, no key). Validates the dispatch: it must
// run from refs/heads/main, the inputs must match their formats, and the commit
// must be on the branch of the chosen channel (latest -> main, next -> dev).
// Writes the plan to $GITHUB_OUTPUT and, for the approver, a job summary with the
// digest of the WHOLE signer checkout (SIGNER_CHECKOUT) and the last commit that
// touched it: compare the digest with the plan summary of the approved run of the
// previous release before approving.
import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { channelName, check, type Channel } from "../../src/distribution/artifact.js";
import { request, requireChannel, type Api } from "./github.js";

export function validateDispatch(env: NodeJS.ProcessEnv) {
  check(env.GITHUB_REF === "refs/heads/main", "release runs only from a dispatch on refs/heads/main");
  const version = env.INPUT_VERSION ?? "";
  const commit = env.INPUT_COMMIT ?? "";
  const channel = (env.INPUT_CHANNEL === "stable" ? "latest" : env.INPUT_CHANNEL) as Channel;
  check(/^3\.\d{6}\.[1-9]\d{0,7}$/.test(version), "invalid version input");
  check(/^[0-9a-f]{40}$/.test(commit), "invalid commit input (40 lowercase hex)");
  check(channelName(channel), "invalid channel input");
  return { version, commit, channel, tag: "v" + version };
}

export const signerPaths = (list: string) => list.split("\n").map(s => s.trim()).filter(Boolean);

// sha256 over "sha256  path\n" lines of every regular file under the signer paths,
// sorted by path. A path that is missing, a link or not a regular file stops.
export function signerDigest(root: string, paths: string[]) {
  const files: string[] = [];
  const walk = (rel: string) => {
    const stat = lstatSync(join(root, rel));
    check(!stat.isSymbolicLink(), `signer path ${rel} is a link`);
    if (stat.isDirectory()) for (const name of readdirSync(join(root, rel))) walk(join(rel, name));
    else { check(stat.isFile(), `signer path ${rel} is not a regular file`); files.push(rel); }
  };
  for (const p of paths) walk(p.replace(/\/$/, ""));
  const lines = files.sort().map(f => `${createHash("sha256").update(readFileSync(join(root, f))).digest("hex")}  ${f}\n`);
  return { digest: createHash("sha256").update(lines.join("")).digest("hex"), files: files.length };
}

// The newest commit (up to `at`) that touched any signer path.
export async function lastSignerCommit(api: Api, at: string, paths: string[]) {
  let best: { sha: string; date: string } | null = null;
  for (const p of paths) {
    const r = await request(api, `/commits?sha=${at}&path=${encodeURIComponent(p.replace(/\/$/, ""))}&per_page=1`);
    check(r.status === 200, `commit history of ${p} answered HTTP ${r.status}`);
    const [c] = await r.json() as Array<{ sha: string; commit: { committer: { date: string } } }>;
    if (c && (!best || c.commit.committer.date > best.date)) best = { sha: c.sha, date: c.commit.committer.date };
  }
  check(best, "no commit touches the signer paths");
  return best.sha;
}

if (import.meta.main) {
  const plan = validateDispatch(process.env);
  const api: Api = { repo: process.env.GITHUB_REPOSITORY!, http: fetch, token: process.env.GH_TOKEN };
  await requireChannel(api, plan.commit, plan.channel);
  const paths = signerPaths(process.env.SIGNER_CHECKOUT ?? "");
  const signer = signerDigest(".", paths);
  const signerCommit = await lastSignerCommit(api, process.env.GITHUB_SHA!, paths);
  const out = process.env.GITHUB_OUTPUT!;
  for (const [k, v] of Object.entries({ ...plan, signer_digest: signer.digest, signer_commit: signerCommit })) {
    appendFileSync(out, `${k}=${v}\n`);
  }
  appendFileSync(process.env.GITHUB_STEP_SUMMARY!, [
    `### Plan ${plan.tag} (${plan.channel})`, `- commit to release: \`${plan.commit}\``,
    `- dispatched from \`${process.env.GITHUB_REF}\` at \`${process.env.GITHUB_SHA}\``,
    `- signer checkout digest (${signer.files} files): \`${signer.digest}\``,
    `- last commit touching the signer: \`${signerCommit}\``,
    "- BEFORE approving, compare the digest with the plan summary of the APPROVED run of the previous release",
    "  (runs are named \"Release <version> (<channel>)\": `gh run list --workflow release-signed.yml`; the run whose sign job succeeded)", "",
  ].join("\n"));
  console.log(JSON.stringify({ plan, signer: { ...signer, commit: signerCommit } }));
}
