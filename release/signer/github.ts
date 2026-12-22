// Minimal GitHub REST access for the release jobs that hold the TOKEN (never the
// signing key). Distinguishes a valid negative answer from an API failure:
// transient failures (network, 5xx, 429) are retried a bounded number of times and
// then reported as INDETERMINATE, which every caller treats as "stop".
import { check, type Channel, type Envelope } from "../../src/distribution/artifact.js";
import type { PublishedRelease } from "./predecessor.js";

export type Http = (url: string, init?: RequestInit) => Promise<Response>;
export type Api = { repo: string; http: Http; token?: string; attempts?: number; pause?: (ms: number) => Promise<void> };

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export async function request(api: Api, path: string, init: RequestInit = {}): Promise<Response> {
  const attempts = api.attempts ?? 3;
  let last = "";
  for (let i = 0; i < attempts; i++) {
    try {
      const headers: Record<string, string> = { Accept: "application/vnd.github+json", ...(init.headers as Record<string, string>) };
      if (api.token) headers.Authorization = `Bearer ${api.token}`;
      const response = await api.http(`https://api.github.com/repos/${api.repo}${path}`, { ...init, headers });
      if (response.status < 500 && response.status !== 429) return response;
      last = `HTTP ${response.status}`;
    } catch (cause) {
      last = String((cause as Error)?.message ?? cause);
    }
    if (i + 1 < attempts) await (api.pause ?? sleep)(1000 * 3 ** i);
  }
  check(false, `GitHub API indeterminate after ${attempts} attempts (${last}): stopping`);
}

// Is `commit` reachable from `branch`? true / false only from a valid answer.
export async function commitOnBranch(api: Api, commit: string, branch: "main" | "dev"): Promise<boolean> {
  check(/^[0-9a-f]{40}$/.test(commit), "invalid commit");
  const response = await request(api, `/compare/${commit}...${branch}`);
  check(response.status === 200, `compare ${commit.slice(0, 12)}...${branch} answered HTTP ${response.status}`);
  const status = String((await response.json() as { status?: unknown }).status);
  check(["ahead", "identical", "behind", "diverged"].includes(status), `unexpected compare status ${status}`);
  return status === "ahead" || status === "identical";
}

// The channel the operator chose must match the branch the commit is on:
// latest (stable) requires main, next requires dev. A commit on both may go to either.
export async function requireChannel(api: Api, commit: string, channel: Channel) {
  const branch = channel === "latest" ? "main" : "dev";
  check(await commitOnBranch(api, commit, branch), `commit ${commit.slice(0, 12)} is not on ${branch}, refusing channel ${channel}`);
}

export type ListedRelease = PublishedRelease & { id: number; prerelease: boolean; assetIds: Record<string, number> };

// One listing serves every later read: asset ids come from it, so reading a catalog
// costs one request (no per-tag lookup).
export async function listReleases(api: Api): Promise<ListedRelease[]> {
  const all: ListedRelease[] = [];
  for (let page = 1; page < 100; page++) {
    const response = await request(api, `/releases?per_page=100&page=${page}`);
    check(response.status === 200, `listing releases answered HTTP ${response.status}`);
    const batch = await response.json() as Array<{ id: number; tag_name: string; draft: boolean; prerelease?: boolean;
      assets: { id: number; name: string }[] }>;
    for (const r of batch) {
      all.push({ id: r.id, tag: r.tag_name, draft: r.draft, prerelease: r.prerelease === true,
        assets: r.assets.map(a => a.name), assetIds: Object.fromEntries(r.assets.map(a => [a.name, a.id])) });
    }
    if (batch.length < 100) return all;
  }
  check(false, "too many releases to list");
}

export async function fetchListedCatalog(api: Api, release: ListedRelease, asset: string): Promise<Envelope> {
  const id = release.assetIds[asset];
  check(Number.isSafeInteger(id), `release ${release.tag} lacks ${asset}`);
  const data = await request(api, `/releases/assets/${id}`, { headers: { Accept: "application/octet-stream" } });
  check(data.status === 200, `asset ${asset} of ${release.tag} answered HTTP ${data.status}`);
  return JSON.parse(await data.text());
}

// A WRITE is attempted exactly once (a retried POST could create a second draft).
// Any answer other than a definite HTTP status below 500 is UNCERTAIN: the caller
// must re-read the remote state before deciding anything.
export type WriteResult = { status: number; body: unknown } | { uncertain: string };
export async function write(api: Api, url: string, init: RequestInit): Promise<WriteResult> {
  try {
    const headers: Record<string, string> = { Accept: "application/vnd.github+json", ...(init.headers as Record<string, string>) };
    if (api.token) headers.Authorization = `Bearer ${api.token}`;
    const full = url.startsWith("https://") ? url : `https://api.github.com/repos/${api.repo}${url}`;
    const response = await api.http(full, { ...init, headers });
    if (response.status >= 500 || response.status === 429) return { uncertain: `HTTP ${response.status}` };
    const text = await response.text();
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: response.status, body };
  } catch (cause) {
    return { uncertain: String((cause as Error)?.message ?? cause) };
  }
}
