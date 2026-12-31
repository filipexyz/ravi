import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { PUBLICATION_CONCURRENCY } from "./concurrency.js";
import { GithubError, type GithubRequest } from "./github.js";
import { withRateLimitPause } from "./rate-limit.js";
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
  let started = 0;
  const request: GithubRequest = async (endpoint, method, body) => {
    const kind = method === "GET" ? "GET" : method === "POST" ? "POST" : null;
    if (kind) peak[kind] = Math.max(peak[kind], ++inFlight[kind]);
    if (method === "POST" && /\/git\/(blobs|trees|commits)$/.test(endpoint)) started++;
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
  return { request, peak, posts: () => posts, started: () => started };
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
    // The policy is fixed here, not read from the constant: 8 in flight. A serial walk keeps 1.
    expect(PUBLICATION_CONCURRENCY).toBe(8);
    expect(github.peak.GET).toBeGreaterThanOrEqual(4);
    expect(github.peak.GET).toBeLessThanOrEqual(8);
    expect(github.peak.POST).toBeGreaterThanOrEqual(4);
    expect(github.peak.POST).toBeLessThanOrEqual(8);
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

  it("stops starting uploads after the first failure, and reports it", async () => {
    largeBranch();
    const failing = slowGithub(5, 1);
    const first = await preparePublication(f.input(), failing.request);
    const error = await executePublication(first, failing.request, f.options).catch((caught) => caught);
    expect(error).toMatchObject({ code: "GITHUB_REQUEST_FAILED", details: { partial: { phase: "objects" } } });
    // Counted when each POST starts: only the requests already in flight when the first failed were sent.
    expect(failing.started()).toBeLessThanOrEqual(8);
  }, 120_000);

  it("keeps every failed upload's outcome: a secret refusal leads, an uncertain one makes the attempt uncertain", async () => {
    for (const secretFirst of [true, false]) {
      f?.close();
      f = publicationFixture();
      writeFileSync(join(f.cwd, "secret.txt"), "token-shaped fixture\n");
      writeFileSync(join(f.cwd, "flaky.txt"), "flaky\n");
      f.git(["add", "."]);
      f.git(["commit", "-m", "two new blobs"]);
      const secret = Buffer.from("token-shaped fixture\n").toString("base64");
      const flaky = Buffer.from("flaky\n").toString("base64");
      const request: GithubRequest = async (endpoint, method, body) => {
        const content = (body as { content?: string } | undefined)?.content;
        if (method === "POST" && endpoint.endsWith("/git/blobs") && (content === secret || content === flaky)) {
          // Both requests are in flight together; the order of their answers is the variable.
          await new Promise((resolve) => setTimeout(resolve, (content === secret) === secretFirst ? 5 : 40));
          if (content === secret)
            throw new GithubError(422, { message: "Secret detected in content", secretTokenTypes: ["SLACK"] });
          throw new GithubError(502);
        }
        return await f.request(endpoint, method, body);
      };
      const prepared = await preparePublication(f.input(), request);
      const error = await executePublication(prepared, request, f.options).catch((caught) => caught);
      expect(error).toMatchObject({
        code: "GITHUB_SECRET_DETECTED",
        details: { retryable: false, partial: { phase: "objects", uncertain: true } },
      });
      expect(error.message).toContain("secret.txt");
      expect(error.message).toContain("1 other object upload(s) also failed");
      expect(error.message).toContain("without a definite answer");
      const rows = f.db
        .query(
          "SELECT state,detail_json FROM pr_publication_events WHERE phase='objects' AND state IN ('failed','uncertain')",
        )
        .all() as { state: string; detail_json: string }[];
      const own = rows.map((row) => ({ state: row.state, ...JSON.parse(row.detail_json) }));
      expect(own.find((row) => row.path === "secret.txt")).toMatchObject({
        state: "failed",
        errorCode: "GITHUB_SECRET_DETECTED",
        status: 422,
      });
      expect(own.find((row) => row.path === "flaky.txt")).toMatchObject({
        state: "uncertain",
        errorCode: "GITHUB_REQUEST_FAILED",
        status: 502,
      });
      expect(() => f.git(["rev-parse", `refs/heads/${prepared.plan.head}`], undefined, f.remote)).toThrow();
    }
  }, 120_000);

  it("sends no new read after the first failed one, drains the rest, and leaves no rejection unhandled", async () => {
    f = publicationFixture();
    mkdirSync(join(f.cwd, "x"));
    for (let file = 0; file < 12; file++) writeFileSync(join(f.cwd, "x", `f${file}.txt`), `x ${file}\n`);
    f.git(["add", "."]);
    f.git(["commit", "-m", "twelve blobs"]);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blobReads = 0;
    let failed = false;
    const request: GithubRequest = async (endpoint, method, body) => {
      if (method === "GET" && /\/git\/blobs\/[a-f0-9]{40}$/.test(endpoint)) {
        blobReads++;
        if (!failed) {
          failed = true;
          await new Promise((resolve) => setTimeout(resolve, 20));
          setTimeout(release, 20);
          throw new GithubError(502);
        }
        await gate;
      }
      return await f.request(endpoint, method, body);
    };
    try {
      const error = await preparePublication(f.input(), request).catch((caught) => caught);
      expect(error).toBeInstanceOf(GithubError);
      expect((error as GithubError).status).toBe(502);
      const atFailure = blobReads;
      await new Promise((resolve) => setTimeout(resolve, 100));
      // At most the 8 slots were ever used, and nothing was sent after the failure was returned.
      expect(atFailure).toBeLessThanOrEqual(8);
      expect(blobReads).toBe(atFailure);
      expect(unhandled).toEqual([]);
      expect(f.calls.filter((call) => call.method !== "GET")).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 120_000);

  it("refuses a new submodule before reading any entry of its tree", async () => {
    f = publicationFixture();
    mkdirSync(join(f.cwd, "y"));
    for (let file = 0; file < 9; file++) writeFileSync(join(f.cwd, "y", `f${file}.txt`), `y ${file}\n`);
    f.git(["add", "."]);
    f.git(["update-index", "--add", "--cacheinfo", `160000,${"c".repeat(40)},y/zz-sub`]);
    // An uninitialized submodule is an empty directory: without it the worktree reads as dirty.
    mkdirSync(join(f.cwd, "y", "zz-sub"));
    f.git(["commit", "-m", "blobs and a submodule"]);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let childReads = 0;
      const request: GithubRequest = async (endpoint, method, body) => {
        if (method === "GET" && /\/git\/blobs\/[a-f0-9]{40}$/.test(endpoint)) childReads++;
        return await f.request(endpoint, method, body);
      };
      const before = new Set(f.calls.map((call) => call.endpoint));
      const error = await preparePublication(f.input(), request).catch((caught) => caught);
      expect(error).toMatchObject({ code: "GIT_FORMAT_UNSUPPORTED" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      // The blobs of `y` are never asked about: the refusal comes before their tree's children start.
      const yBlobs = f
        .git(["ls-tree", "HEAD:y"])
        .toString()
        .split("\n")
        .filter((line) => line.includes(" blob "))
        .map((line) => line.split(/\s+/)[2]);
      expect(
        f.calls.filter((call) => !before.has(call.endpoint) && yBlobs.some((sha) => call.endpoint.endsWith(sha!))),
      ).toEqual([]);
      expect(childReads).toBeLessThanOrEqual(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 120_000);

  it("waits out a secondary rate limit and finishes the publication", async () => {
    largeBranch();
    const sleeps: number[] = [];
    let limitedOnce = false;
    const base = slowGithub(1);
    const limited: GithubRequest = async (endpoint, method, body) => {
      if (!limitedOnce && method === "POST" && endpoint.endsWith("/git/blobs")) {
        limitedOnce = true;
        throw new GithubError(
          403,
          { message: "You have exceeded a secondary rate limit.", secretTokenTypes: [] },
          { retryAfterSeconds: 3, remaining: null, resetEpochSeconds: null },
        );
      }
      return await base.request(endpoint, method, body);
    };
    // A fake clock that only moves when the pause sleeps, so the wait is measured, not slept.
    let clock = 1_000_000;
    const request = withRateLimitPause(limited, {
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
    });
    const prepared = await preparePublication(f.input(), request);
    const result = await executePublication(prepared, request, f.options);
    expect(result.remoteSha).toBe(prepared.plan.localSha);
    expect(sleeps.length).toBeGreaterThanOrEqual(1);
    expect(sleeps[0]).toBe(3_000);
    expect(base.posts()).toBe(prepared.plan.objectCount);
  }, 120_000);
});
