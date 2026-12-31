import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { PUBLICATION_CONCURRENCY } from "./concurrency.js";
import { GithubError, type GithubRequest } from "./github.js";
import { executePublication, preparePublication } from "./service.js";
import { publicationFixture } from "./test-fixture.js";

let f: ReturnType<typeof publicationFixture>;
let state: string | null = null;
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-pr-concurrency-");
});
afterEach(async () => {
  f?.close();
  await cleanupIsolatedRaviState(state);
  state = null;
});

const DIRS = 40;
const FILES = 20;

/**
 * The fixture's branch (one commit: a blob, a tree, a commit) plus a commit that adds 800 files in 40
 * directories: 800 blobs, 40 directory trees, the `big` tree, a new root tree and the commit.
 */
function largeBranch() {
  f = publicationFixture();
  for (let dir = 0; dir < DIRS; dir++) {
    mkdirSync(join(f.cwd, "big", `d${dir}`), { recursive: true });
    for (let file = 0; file < FILES; file++)
      writeFileSync(join(f.cwd, "big", `d${dir}`, `f${file}.txt`), `dir ${dir} file ${file}\n`);
  }
  f.git(["add", "."]);
  f.git(["commit", "-m", "large change"]);
}

/**
 * The fixture's GitHub with a fixed latency per request. It counts how many requests overlap, by
 * method, and refuses a commit whose tree GitHub does not hold yet (the tree endpoint already refuses
 * a tree naming a missing object: `git mktree` checks every entry).
 */
function slowGithub(latencyMs: number, failAtPost?: number) {
  const inFlight = { GET: 0, POST: 0 };
  const peak = { GET: 0, POST: 0 };
  let posts = 0;
  const request: GithubRequest = async (endpoint, method, body) => {
    const kind = method === "GET" ? "GET" : method === "POST" ? "POST" : null;
    if (kind) peak[kind] = Math.max(peak[kind], ++inFlight[kind]);
    try {
      await new Promise((resolve) => setTimeout(resolve, latencyMs));
      if (method === "POST" && /\/git\/(blobs|trees|commits)$/.test(endpoint)) {
        posts++;
        if (failAtPost !== undefined && posts === failAtPost) throw new GithubError(502);
        if (endpoint.endsWith("/git/commits")) f.git(["cat-file", "-e", body!.tree as string], undefined, f.remote);
      }
      return await f.request(endpoint, method, body);
    } finally {
      if (kind) inFlight[kind]--;
    }
  };
  return { request, peak, posts: () => posts };
}

describe("publication of a large branch", () => {
  it("asks and uploads up to the concurrency limit, in dependency order", async () => {
    largeBranch();
    const github = slowGithub(10);
    const started = Date.now();
    const prepared = await preparePublication(f.input(), github.request);
    const preflightMs = Date.now() - started;
    expect(prepared.plan.objectCount).toBe(3 + DIRS * FILES + DIRS + 2 + 1);
    // Every planned tree comes after the blobs and trees it names; the commit comes last.
    const seen = new Set<string>();
    for (const object of prepared.objects) {
      if (object.type === "tree")
        for (const entry of object.payload.tree as { sha: string }[])
          expect(seen.has(entry.sha) || !prepared.objects.some((other) => other.sha === entry.sha)).toBe(true);
      seen.add(object.sha);
    }
    expect(prepared.objects.at(-1)!.type).toBe("commit");
    const uploadStarted = Date.now();
    const result = await executePublication(prepared, github.request, f.options);
    const uploadMs = Date.now() - uploadStarted;
    expect(result.remoteSha).toBe(prepared.plan.localSha);
    expect(
      f
        .git(["rev-parse", `refs/heads/${prepared.plan.head}`], undefined, f.remote)
        .toString()
        .trim(),
    ).toBe(prepared.plan.localSha);
    // A serial walk keeps one request in flight; this one keeps the limit busy, and never more.
    expect(github.peak.GET).toBeGreaterThanOrEqual(PUBLICATION_CONCURRENCY / 2);
    expect(github.peak.GET).toBeLessThanOrEqual(PUBLICATION_CONCURRENCY);
    expect(github.peak.POST).toBeGreaterThanOrEqual(PUBLICATION_CONCURRENCY / 2);
    expect(github.peak.POST).toBeLessThanOrEqual(PUBLICATION_CONCURRENCY);
    expect(github.posts()).toBe(prepared.plan.objectCount);
    console.log(
      `[pr-concurrency] ${prepared.plan.objectCount} objects at 10 ms per request: preflight ${preflightMs} ms, upload ${uploadMs} ms, peak GET ${github.peak.GET}, peak POST ${github.peak.POST}`,
    );
  }, 120_000);

  it("a rerun after a failure mid-upload skips every object GitHub already accepted", async () => {
    largeBranch();
    const failing = slowGithub(2, 300);
    const first = await preparePublication(f.input(), failing.request);
    const error = await executePublication(first, failing.request, f.options).catch((caught) => caught);
    expect(error).toMatchObject({
      code: "GITHUB_REQUEST_FAILED",
      details: { partial: { phase: "objects", uncertain: true } },
    });
    // No ref moved: the branch does not exist on GitHub yet.
    expect(() => f.git(["rev-parse", `refs/heads/${first.plan.head}`], undefined, f.remote)).toThrow();
    const accepted = first.objects.filter((object) => {
      try {
        f.git(["cat-file", "-e", object.sha], undefined, f.remote);
        return true;
      } catch {
        return false;
      }
    });
    expect(accepted.length).toBeGreaterThanOrEqual(299);

    const github = slowGithub(2);
    const retry = await preparePublication(f.input(), github.request);
    const retried = new Set(retry.objects.map((object) => object.sha));
    for (const object of accepted) expect(retried.has(object.sha)).toBe(false);
    expect(retry.plan.objectCount).toBe(first.plan.objectCount - accepted.length);
    const result = await executePublication(retry, github.request, f.options);
    expect(result.remoteSha).toBe(first.plan.localSha);
    expect(github.posts()).toBe(retry.plan.objectCount);
  }, 120_000);

  it("stops starting uploads after the first failure", async () => {
    largeBranch();
    const failing = slowGithub(5, 1);
    const first = await preparePublication(f.input(), failing.request);
    await executePublication(first, failing.request, f.options).catch(() => undefined);
    // Only the requests already in flight when the first one failed can finish.
    expect(failing.posts()).toBeLessThanOrEqual(PUBLICATION_CONCURRENCY);
  }, 120_000);
});
