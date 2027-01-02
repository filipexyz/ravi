import { CliExpectedError } from "../cli/expected-error.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparePublication, executePublication } from "./service.js";
import { publicationBudgetMs } from "./budget.js";
import { publicationFixture } from "./test-fixture.js";
import {
  PUBLICATION_RECOVERY_CODES,
  prError,
  projectPublicationDetails,
  publicationFailureHeadline,
  COMMIT_IDENTITY_RECOVERY_ACTION,
  publicationRecoveryAction,
} from "./contracts.js";
import { githubClient, GithubError, parseGithubErrorBody, type GithubRequest } from "./github.js";
import { LocalGit } from "./git.js";
import { ContractError } from "../cli/agent-contract.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { registerInboundSlackThread, closeSlackThreadLifecycle } from "../channels/slack/thread-lifecycle-store.js";
import { deleteSession, getOrCreateSession } from "../router/sessions.js";
import { getDb } from "../router/router-db.js";

let f: ReturnType<typeof publicationFixture>;
let state: string | null = null;
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-pr-service-");
});
afterEach(async () => {
  f?.close();
  await cleanupIsolatedRaviState(state);
  state = null;
});
const mutations = () => f.calls.filter((call) => call.method !== "GET");
/** The published branch on the remote, or null if no push ever reached it. */
const remoteHead = () => {
  try {
    return f.git(["rev-parse", "--verify", "-q", "refs/heads/fix/publish"], undefined, f.remote).toString().trim();
  } catch {
    return null;
  }
};
/** The local repository's own pre-push hook, the one a real push runs. */
const localHook = (body: string) => {
  const hook = join(f.cwd, ".git", "hooks", "pre-push");
  writeFileSync(hook, `#!/bin/sh\n${body}`);
  chmodSync(hook, 0o755);
};
/** The remote refuses every push with this message, the way GitHub's rules print on stderr. */
const remoteRefuses = (message: string) => {
  const hook = join(f.remote, "hooks", "pre-receive");
  writeFileSync(hook, `#!/bin/sh\necho "${message}" >&2\nexit 1\n`);
  chmodSync(hook, 0o755);
};
async function publish(request: GithubRequest = f.request) {
  const prepared = await preparePublication(f.input(), request);
  return executePublication(prepared, request, f.options);
}

function threadInput() {
  const input = f.input();
  const childKey = `${input.context.sessionKey}:thread:1.2`;
  getOrCreateSession(childKey, "test", f.cwd, { name: "publisher-thread" });
  registerInboundSlackThread({
    parentSessionKey: input.context.sessionKey,
    parentSessionName: input.context.sessionName,
    childSessionKey: childKey,
    childSessionName: "publisher-thread",
    accountId: "slack",
    instanceId: "slack-test",
    platformChatId: "C-test",
    threadCanonicalChatId: "chat-thread-test",
    providerThreadId: "1.2",
  });
  return {
    ...input,
    context: {
      ...input.context,
      sessionKey: childKey,
      sessionName: "publisher-thread",
      source: { ...input.context.source, threadId: "1.2" },
    },
  };
}

describe("publication lifecycle across the push", () => {
  it.each(["missing", "ambiguous", "parent-missing", "root-missing"])(
    "rejects %s ownership before any GitHub request or journal",
    async (kind) => {
      f = publicationFixture();
      const input = kind === "root-missing" ? f.input() : threadInput();
      if (kind === "missing") runThreadMutation(getDb(), "DELETE FROM slack_thread_lifecycle");
      if (kind === "ambiguous")
        registerInboundSlackThread({
          parentSessionKey: "agent:test:publisher",
          parentSessionName: "publisher",
          childSessionKey: input.context.sessionKey,
          childSessionName: input.context.sessionName,
          accountId: "slack",
          instanceId: "slack-test",
          platformChatId: "C-test",
          threadCanonicalChatId: "chat-thread-other",
          providerThreadId: "3.4",
        });
      if (kind === "parent-missing" || kind === "root-missing") deleteSession("agent:test:publisher");
      const before = getDb().query("SELECT total_changes() AS changes").get();
      await expect(preparePublication(input, f.request)).rejects.toMatchObject({
        code: "PUBLICATION_SESSION_REQUIRED",
      });
      expect(f.calls).toHaveLength(0);
      expect(f.db.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toHaveLength(0);
      expect(getDb().query("SELECT total_changes() AS changes").get()).toEqual(before);
    },
  );

  it("checks again between preview and execute, without uploading or moving the branch", async () => {
    f = publicationFixture();
    const prepared = await preparePublication(threadInput(), f.request);
    runThreadMutation(getDb(), "DELETE FROM slack_thread_lifecycle");
    f.calls.length = 0;
    await expect(executePublication(prepared, f.request, f.options)).rejects.toMatchObject({
      code: "PUBLICATION_SESSION_REQUIRED",
      details: { partial: { phase: "preflight", refPublished: false } },
    });
    expect(f.calls).toHaveLength(0);
    expect(f.triggers).toHaveLength(0);
  });

  it("stops before the push if lineage disappears after the preflight", async () => {
    f = publicationFixture();
    const prepared = await preparePublication(threadInput(), f.request);
    // The lineage goes away as the execution reads the remote branch (a missing ref answers 404, so this runs first).
    const request: GithubRequest = async (endpoint, method, body) => {
      if (endpoint.includes("/git/ref/heads/fix")) runThreadMutation(getDb(), "DELETE FROM slack_thread_lifecycle");
      return await f.request(endpoint, method, body);
    };
    await expect(executePublication(prepared, request, f.options)).rejects.toMatchObject({
      code: "PUBLICATION_SESSION_REQUIRED",
      details: { partial: { phase: "ref", refPublished: false } },
    });
    expect(remoteHead()).toBeNull();
    expect(mutations()).toHaveLength(0);
    expect(f.pr()).toBeNull();
    expect(f.triggers).toHaveLength(0);
  });

  it("keeps the original publisher lineage through child closure/pruning during upload", async () => {
    f = publicationFixture();
    const input = threadInput();
    const prepared = await preparePublication(input, f.request);
    // The open thread that publishes is the one the follow reaches; its close moves the follow to the parent.
    expect(prepared.plan.replySession).toBe("publisher-thread");
    let closed = false;
    const request: GithubRequest = async (endpoint, method, body) => {
      const value = await f.request(endpoint, method, body);
      if (!closed && method === "POST") {
        closeSlackThreadLifecycle({ childSessionKey: input.context.sessionKey });
        deleteSession(input.context.sessionKey);
        closed = true;
      }
      return value;
    };
    const result = await executePublication(prepared, request, f.options);
    expect(result.follow.replySession).toBe("publisher");
    expect(f.triggers[0]).toMatchObject({
      replySession: "publisher",
      replySource: { channel: "slack", accountId: "slack", chatId: "C-test" },
    });
    expect(f.triggers[0]!.replySource?.threadId).toBeUndefined();
  });

  it("arms the CI follow for the open thread that published, in that thread", async () => {
    f = publicationFixture();
    const prepared = await preparePublication(threadInput(), f.request);
    const result = await executePublication(prepared, f.request, f.options);
    expect(result.follow.replySession).toBe("publisher-thread");
    expect(f.triggers).toHaveLength(1);
    expect(f.triggers[0]).toMatchObject({
      replySession: "publisher-thread",
      replySource: { channel: "slack", accountId: "slack", chatId: "C-test", threadId: "1.2" },
    });
  });
});

describe("verified git push publication", () => {
  it("plans without writes, pushes once with no GitHub call per object, ready PR and one follow", async () => {
    f = publicationFixture();
    const plan = await preparePublication(f.input(), f.request);
    expect(plan.plan).toMatchObject({ refAction: "create", prAction: "create", commitCount: 1 });
    expect(mutations()).toHaveLength(0);
    expect(f.db.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toHaveLength(0);
    const result = await executePublication(plan, f.request, f.options);
    expect(result).toMatchObject({
      localSha: f.sha(),
      remoteSha: f.sha(),
      treeSha: f.tree(),
      pr: { ready: true, reused: false },
      checks: { state: "success" },
    });
    expect(f.triggers).toHaveLength(1);
    expect(mutations().some((call) => /\/git\/(blobs|trees|commits|refs)/.test(call.endpoint))).toBe(false);
    expect(f.git(["rev-parse", "fix/publish^{tree}"], undefined, f.remote).toString().trim()).toBe(f.tree());
    f.git(["fsck", "--no-reflogs"], undefined, f.remote);
    const rows = f.db.query("SELECT phase,state,detail_json FROM pr_publication_events").all();
    expect(rows).toContainEqual(expect.objectContaining({ phase: "complete", state: "confirmed" }));
    expect(JSON.stringify(rows)).not.toContain("Validation: focused tests");
    f.calls.length = 0;
    const again = await publish();
    expect(again.publicationId).toBe(result.publicationId);
    expect(again.attemptId).not.toBe(result.attemptId);
    expect(again.pr.reused).toBe(true);
    expect(mutations()).toHaveLength(0);
    expect(f.triggers).toHaveLength(1);
  });

  it("preserves binary bytes, odd path names, executable modes, symlinks, deletion and rename", async () => {
    f = publicationFixture();
    writeFileSync(join(f.cwd, "space tab\tline\n.bin"), Buffer.from([0, 255, 128, 13, 10]));
    writeFileSync(join(f.cwd, "run.sh"), "#!/bin/sh\ntrue\n");
    chmodSync(join(f.cwd, "run.sh"), 0o755);
    symlinkSync("base.txt", join(f.cwd, "link"));
    renameSync(join(f.cwd, "change.txt"), join(f.cwd, "renamed.txt"));
    rmSync(join(f.cwd, "base.txt"));
    f.git(["add", "."]);
    f.git(["commit", "-m", "types and names"]);
    expect((await preparePublication(f.input(), f.request)).plan.commitCount).toBe(2);
    await publish();
    expect(
      f.git(["ls-tree", "-rz", "HEAD"]).equals(f.git(["ls-tree", "-rz", "fix/publish"], undefined, f.remote)),
    ).toBe(true);
  });

  it("preserves merge parent order and non-UTC author/committer times and message bytes", async () => {
    f = publicationFixture();
    const first = f.sha();
    const base = f.git(["rev-parse", "dev"]).toString().trim();
    const raw = `tree ${f.tree()}\nparent ${first}\nparent ${base}\nauthor A <a@example.test> 1700000000 -0330\ncommitter B <b@example.test> 1700000020 +0545\n\nmerge\n\nmessage with trailing spaces  \n`;
    const sha = f.git(["hash-object", "-w", "-t", "commit", "--stdin"], raw).toString().trim();
    f.git(["update-ref", "refs/heads/fix/publish", sha]);
    await publish();
    expect(f.git(["cat-file", "commit", sha], undefined, f.remote).toString()).toBe(raw);
  });

  it("refuses a dirty worktree before any remote write and pushes a signed commit byte for byte", async () => {
    f = publicationFixture();
    writeFileSync(join(f.cwd, "untracked"), "not committed");
    await expect(publish()).rejects.toMatchObject({ code: "WORKTREE_DIRTY" });
    expect(mutations()).toHaveLength(0);
    expect(remoteHead()).toBeNull();
    rmSync(join(f.cwd, "untracked"));
    const raw = f.git(["cat-file", "commit", f.sha()]).toString().replace("\n\n", "\ngpgsig fake-signature\n\n");
    const sha = f.git(["hash-object", "-w", "-t", "commit", "--stdin"], raw).toString().trim();
    f.git(["update-ref", "refs/heads/fix/publish", sha]);
    await publish();
    expect(f.git(["cat-file", "commit", sha], undefined, f.remote).toString()).toBe(raw);
  });

  it("stops on a pushed commit that GitHub reports with another tree, before any PR", async () => {
    f = publicationFixture();
    const bad: GithubRequest = async (endpoint, method, body) =>
      method === "GET" && endpoint.includes("/git/commits/")
        ? { sha: f.sha(), tree: { sha: "f".repeat(40) } }
        : f.request(endpoint, method, body);
    await expect(publish(bad)).rejects.toMatchObject({
      code: "GIT_OBJECT_MISMATCH",
      details: { partial: { phase: "ref" } },
    });
    expect(f.pr()).toBeNull();
  });

  // 01/12: a test fixture shaped like a Slack token was refused by GitHub push protection on blob
  // upload, and the publisher said only "HTTP 422 ... check repository rules and credentials".
  const PLACEHOLDER = "3MsfokBw3zj6lci0epBVa5CFhwx";
  const secretBody = parseGithubErrorBody(
    JSON.stringify({
      message: "Repository rule violations found\n\nSecret detected in content\n\n",
      metadata: { secret_scanning: { bypass_placeholders: [{ placeholder_id: PLACEHOLDER, token_type: "SLACK" }] } },
      documentation_url: "https://docs.github.com/rest/git/blobs#create-a-blob",
      status: "422",
    }),
  );

  it("reads GitHub's refusal body without keeping the bypass placeholder", () => {
    expect(secretBody).toEqual({
      message: "Repository rule violations found Secret detected in content",
      secretTokenTypes: ["SLACK"],
    });
    expect(JSON.stringify(secretBody)).not.toContain(PLACEHOLDER);
    expect(parseGithubErrorBody("not json")).toEqual({ message: null, secretTokenTypes: [] });
    expect(new GithubError(422, secretBody).secretDetected).toBe(true);
    expect(new GithubError(422, { message: "Reference already exists", secretTokenTypes: [] }).secretDetected).toBe(
      false,
    );
  });

  it("keeps GitHub's refusal body from the real gh response", async () => {
    // A stand-in gh on PATH answers like GitHub did on 01/12: headers, then the JSON body, exit 1.
    const bin = mkdtempSync(join(tmpdir(), "ravi-fake-gh-"));
    const response = JSON.stringify({
      message: "Repository rule violations found\n\nSecret detected in content\n\n",
      metadata: { secret_scanning: { bypass_placeholders: [{ placeholder_id: PLACEHOLDER, token_type: "SLACK" }] } },
      status: "422",
    });
    writeFileSync(
      join(bin, "response.txt"),
      `HTTP/2.0 422 Unprocessable Entity\r\nContent-Type: application/json\r\n\r\n${response}`,
    );
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ncat >/dev/null\ncat "${join(bin, "response.txt")}"\nexit 1\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      let error: GithubError | undefined;
      try {
        await githubClient()("repos/o/r/git/blobs", "POST", { content: "eA==", encoding: "base64" });
      } catch (caught) {
        error = caught as GithubError;
      }
      if (!error) throw new Error("the stand-in gh answered 422; the client must throw");
      expect(error).toBeInstanceOf(GithubError);
      expect(error.status).toBe(422);
      expect(error.secretDetected).toBe(true);
      expect(error.body.secretTokenTypes).toEqual(["SLACK"]);
      expect(JSON.stringify(error.body)).not.toContain(PLACEHOLDER);
    } finally {
      process.env.PATH = path;
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("says what GitHub printed when it refuses the push, and journals a known failure", async () => {
    f = publicationFixture();
    remoteRefuses(
      "GH013: Repository rule violations found for refs/heads/fix/publish. Secret detected. To allow it: https://github.com/o/r/security/secret-scanning/unblock-secret/2xYzFixture",
    );
    const error = await publish().catch((caught) => caught);
    expect(error).toMatchObject({
      code: "GIT_PUSH_FAILED",
      details: { retryable: false, partial: { phase: "ref", refPublished: false, uncertain: false } },
    });
    expect(error.message).toContain("GH013");
    expect(error.details.cause).toContain("Secret detected");
    // The unblock link would let anyone holding it allow the secret: removed from cause, message and journal.
    expect(JSON.stringify(error)).not.toContain("unblock-secret");
    expect(error.details.cause).not.toContain("2xYzFixture");
    expect(error.details.cause).toContain("To allow it:");
    expect(remoteHead()).toBeNull();
    expect(f.pr()).toBeNull();
    const rows = f.db
      .query("SELECT phase,state,detail_json FROM pr_publication_events WHERE state IN ('failed','uncertain')")
      .all() as { phase: string; state: string; detail_json: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ phase: "ref", state: "failed" });
    expect(JSON.parse(rows[0].detail_json)).toMatchObject({ errorCode: "GIT_PUSH_FAILED" });
    expect(rows[0].detail_json).not.toContain("unblock-secret");
    expect(publicationFailureHeadline("GIT_PUSH_FAILED")).toContain("did not move the branch");
  });

  it("a failing pre-push hook keeps the branch where it was and creates no PR; a fixed rerun publishes once", async () => {
    f = publicationFixture();
    localHook("echo focused test failed >&2\nexit 1\n");
    const error = await publish().catch((caught) => caught);
    expect(error).toMatchObject({ code: "GIT_PUSH_FAILED", details: { partial: { phase: "ref", uncertain: false } } });
    expect(error.details.cause).toContain("focused test failed");
    expect(remoteHead()).toBeNull();
    expect(f.pr()).toBeNull();
    localHook("exit 0\n");
    expect((await publish()).remoteSha).toBe(f.sha());
    expect(f.calls.filter((call) => call.endpoint.endsWith("/pulls") && call.method === "POST")).toHaveLength(1);
  });

  it("gives the hook the environment of an agent shell, never the daemon's secrets", async () => {
    f = publicationFixture();
    const seen = join(f.root, "hook-env");
    localHook(`env > "${seen}"\nexit 0\n`);
    const secretName = "PUBLISH_FIXTURE_API_KEY";
    const previous = process.env[secretName];
    process.env[secretName] = ["sk", "fixture0123456789abcdef"].join("-");
    try {
      await publish();
    } finally {
      if (previous === undefined) delete process.env[secretName];
      else process.env[secretName] = previous;
    }
    const env = readFileSync(seen, "utf8");
    expect(env).not.toContain(secretName);
    expect(env).toContain("PATH=");
    // A ravi the hook calls is an automation, never the operator's terminal.
    expect(env).toContain("RAVI_AUTOMATION_PRINCIPAL=automation:job:pr-publish");
  });

  it("moves only the branch, even when the repository follows tags on push", async () => {
    f = publicationFixture();
    f.git(["config", "push.followTags", "true"]);
    f.git(["tag", "-a", "v9", "-m", "annotated"]);
    await publish();
    expect(f.git(["tag", "--list"], undefined, f.remote).toString().trim()).toBe("");
  });

  it("checks the identity of a commit a stale local tracking ref of the base reaches", async () => {
    f = publicationFixture();
    const base = f.git(["rev-parse", "dev"]).toString().trim();
    f.git(["checkout", "-q", "-b", "stale", base]);
    f.git([
      "-c",
      "user.name=c",
      "-c",
      "user.email=r@x",
      "commit",
      "--allow-empty",
      "-m",
      "never on the selected repository",
      "--author=a <r@x>",
    ]);
    const stale = f.sha();
    f.git(["update-ref", "refs/remotes/origin/dev", stale]);
    f.git(["checkout", "-q", "fix/publish"]);
    f.git(["merge", "-q", "--no-edit", "stale"]);
    await expect(publish()).rejects.toMatchObject({ code: "COMMIT_IDENTITY_INVALID" });
    expect(remoteHead()).toBeNull();
  });

  it("runs the repository's pre-push hook: the push is never made with hooks off", async () => {
    f = publicationFixture();
    const marker = join(f.root, "hook-ran");
    localHook(`touch "${marker}"\nexit 0\n`);
    await publish();
    expect(existsSync(marker)).toBe(true);
  });

  it("carries GitHub's message for an API refusal after the push, and keeps 5xx retryable and uncertain", async () => {
    f = publicationFixture();
    const refused: GithubRequest = async (endpoint, method, body) => {
      if (method === "POST" && endpoint.endsWith("/pulls"))
        throw new GithubError(422, { message: "A pull request already exists", secretTokenTypes: [] });
      return await f.request(endpoint, method, body);
    };
    const error = await publish(refused).catch((caught) => caught);
    expect(error).toMatchObject({
      code: "GITHUB_REQUEST_FAILED",
      details: { retryable: false, status: 422, partial: { phase: "pr", refPublished: true, uncertain: false } },
    });
    expect(error.message).toContain("pr phase");
    expect(error.message).toContain("A pull request already exists");

    f.close();
    f = publicationFixture();
    const flaky: GithubRequest = async (endpoint, method, body) => {
      if (method === "POST" && endpoint.endsWith("/pulls")) throw new GithubError(503);
      return await f.request(endpoint, method, body);
    };
    const transient = await publish(flaky).catch((caught) => caught);
    expect(transient).toMatchObject({
      code: "GITHUB_REQUEST_FAILED",
      details: { retryable: true, partial: { uncertain: true } },
    });
  });

  /** The budget runs out the way it does in production: the signal kills git push (and its hook). */
  const expiringGit = (afterMs: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), afterMs);
    return new LocalGit(f.cwd, controller.signal);
  };

  it("timeout_during_push_reports_the_phase_and_that_the_branch_may_be_on_github", async () => {
    f = publicationFixture();
    localHook("sleep 30\n");
    const prepared = await preparePublication(f.input(), f.request, expiringGit(1500));
    const error = await executePublication(prepared, f.request, f.options).catch((caught) => caught);
    expect(error).toMatchObject({
      code: "PUBLICATION_TIMEOUT",
      details: {
        retryable: true,
        timeout: {
          phase: "ref",
          budgetMs: publicationBudgetMs(prepared.plan.uploadBytes),
          objectCount: null,
          uploadBytes: null,
        },
        partial: { phase: "ref", refPublished: false, uncertain: true },
      },
    });
    expect(error.message).toContain("in phase ref, while git push ran");
    expect(error.message).toContain("RAVI_PR_PUBLISH_TIMEOUT_MS");
    // The variable is read where the publication runs: for a session turn, the daemon, not the caller's shell (E12).
    expect(error.message).toContain("the process that publishes (the daemon, for a session turn)");
    expect(projectPublicationDetails(error.details)).toMatchObject({ timeout: error.details.timeout });
    expect(publicationFailureHeadline("PUBLICATION_TIMEOUT", projectPublicationDetails(error.details))).toContain(
      "in phase ref, while git push ran",
    );
    expect(f.pr()).toBeNull();
  }, 20_000);

  it("retry_after_timeout_publishes_once", async () => {
    f = publicationFixture();
    localHook("sleep 30\n");
    const first = await preparePublication(f.input(), f.request, expiringGit(1500));
    await expect(executePublication(first, f.request, f.options)).rejects.toMatchObject({
      code: "PUBLICATION_TIMEOUT",
    });
    expect(f.pr()).toBeNull();
    localHook("exit 0\n");
    const result = await publish();
    expect(result.remoteSha).toBe(first.plan.localSha);
    expect(f.calls.filter((call) => call.endpoint.endsWith("/pulls") && call.method === "POST")).toHaveLength(1);
  }, 20_000);

  it("timeout_after_preflight_reports_measured_totals", async () => {
    f = publicationFixture();
    const prepared = await preparePublication(f.input(), f.request);
    f.calls.length = 0;
    // The deadline ends after the preflight, e.g. during the health probe: the first authorization sees it.
    const expired = {
      ...f.options,
      authorize: () => {
        throw prError("PUBLICATION_TIMEOUT", "Publication time budget expired.", { retryable: true });
      },
    };
    const error = await executePublication(prepared, f.request, expired).catch((caught) => caught);
    expect(error).toMatchObject({
      code: "PUBLICATION_TIMEOUT",
      details: {
        retryable: true,
        timeout: {
          phase: "preflight",
          budgetMs: publicationBudgetMs(prepared.plan.uploadBytes),
          objectsUploaded: 0,
          objectCount: prepared.plan.objectCount,
          bytesUploaded: 0,
          uploadBytes: prepared.plan.uploadBytes,
        },
      },
    });
    expect(error.message).toContain("budget in phase preflight, after uploading 0 of 3 objects");
    expect(mutations()).toHaveLength(0);
  });

  it("request_timeout_is_not_reported_as_budget_expiry", async () => {
    f = publicationFixture();
    let stopped = false;
    // One GitHub request passes its own subprocess limit while the publication deadline is still far away.
    const slowPull: GithubRequest = async (endpoint, method, body) => {
      if (!stopped && method === "POST" && endpoint.endsWith("/pulls")) {
        stopped = true;
        throw prError("PUBLICATION_REQUEST_TIMEOUT", "One gh request exceeded its own 20s limit.", {
          retryable: true,
        });
      }
      return await f.request(endpoint, method, body);
    };
    const prepared = await preparePublication(f.input(), slowPull);
    const error = await executePublication(prepared, slowPull, f.options).catch((caught) => caught);
    expect(error).toMatchObject({
      code: "PUBLICATION_REQUEST_TIMEOUT",
      details: { retryable: true, partial: { phase: "pr", refPublished: true } },
    });
    expect(error.details.timeout).toBeUndefined();
    expect(error.message).not.toContain("budget in phase");
    expect(error.message).not.toContain("raises the budget");
  });

  it("recovers successful ref and PR mutations whose responses were lost", async () => {
    f = publicationFixture();
    const lost: GithubRequest = async (endpoint, method, body) => {
      const value = await f.request(endpoint, method, body);
      if (method === "POST" && (endpoint.endsWith("/git/refs") || endpoint.endsWith("/pulls")))
        throw new GithubError(503);
      return value;
    };
    expect((await publish(lost)).pr.ready).toBe(true);
    expect(f.triggers).toHaveLength(1);
  });

  it("waits for a PR head that trails the published ref, then completes once with no write to the PR", async () => {
    f = publicationFixture();
    f.setPr();
    const sleeps: number[] = [];
    f.options.publication.convergence = { sleep: async (ms: number) => void sleeps.push(ms) };
    let reads = 0;
    const lagging: GithubRequest = async (endpoint, method, body) => {
      const value = (await f.request(endpoint, method, body)) as
        | { head?: { sha: string } }
        | { head?: { sha: string } }[];
      const trails = (pr: { head?: { sha: string } }) => ({ ...pr, head: { ...pr.head, sha: "b".repeat(40) } });
      if (endpoint.includes("/pulls?")) return (value as { head?: { sha: string } }[]).map(trails);
      if (endpoint.endsWith("/pulls/7") && reads++ < 2) return trails(value as { head?: { sha: string } });
      return value;
    };
    const result = await publish(lagging);
    expect(result.pr).toMatchObject({ number: 7, reused: true, ready: true });
    expect(sleeps).toEqual([250, 500, 1000]);
    expect(f.watches).toHaveLength(1);
    expect(f.triggers).toHaveLength(1);
    expect(mutations().filter((call) => call.endpoint.includes("/pulls"))).toEqual([]);
  });

  it("fails closed after the bounded re-reads, keeps the ref and the PR untouched and lets a rerun finish", async () => {
    f = publicationFixture();
    f.setPr();
    f.options.publication.convergence = { sleep: async () => {} };
    let trailing = true;
    const lagging: GithubRequest = async (endpoint, method, body) => {
      const value = (await f.request(endpoint, method, body)) as
        | { head?: { sha: string } }
        | { head?: { sha: string } }[];
      const trails = (pr: { head?: { sha: string } }) =>
        trailing ? { ...pr, head: { ...pr.head, sha: "b".repeat(40) } } : pr;
      if (endpoint.includes("/pulls?")) return (value as { head?: { sha: string } }[]).map(trails);
      if (endpoint.endsWith("/pulls/7")) return trails(value as { head?: { sha: string } });
      return value;
    };
    const failure = await publish(lagging).catch((error) => error);
    expect(failure).toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
      details: { retryable: true, partial: { phase: "pr", refPublished: true, prNumber: 7 } },
    });
    expect(failure.message).toContain("head.sha");
    expect(f.watches).toHaveLength(0);
    expect(f.db.query("SELECT phase FROM pr_publication_events WHERE phase='complete'").all()).toEqual([]);
    trailing = false;
    expect((await publish(lagging)).pr).toMatchObject({ number: 7, ready: true });
    expect(f.watches).toHaveLength(1);
    expect(f.triggers).toHaveLength(1);
  });

  it("exhausts in the verify phase with the follow already reconciled, and a rerun changes nothing", async () => {
    f = publicationFixture();
    f.setPr();
    f.options.publication.convergence = { sleep: async () => {} };
    let trailing = true;
    // The list read is right (the pr phase passes); only the final verification read trails.
    const lagging: GithubRequest = async (endpoint, method, body) => {
      const value = (await f.request(endpoint, method, body)) as { head?: { sha: string } };
      if (endpoint.endsWith("/pulls/7") && trailing) return { ...value, head: { ...value.head, sha: "b".repeat(40) } };
      return value;
    };
    const failure = await publish(lagging).catch((error) => error);
    expect(failure).toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
      details: { retryable: true, partial: { phase: "verify", prNumber: 7 } },
    });
    expect(f.watches).toHaveLength(1);
    expect(f.triggers).toHaveLength(1);
    expect(f.db.query("SELECT phase FROM pr_publication_events WHERE phase='complete'").all()).toEqual([]);
    // The journal says where it stopped: the follow rows are there and the failure is booked in `verify`.
    expect(f.db.query("SELECT state FROM pr_publication_events WHERE phase='verify'").all()).toEqual([
      { state: "failed" },
    ]);
    expect(f.db.query("SELECT state FROM pr_publication_events WHERE phase='follow'").all()).toEqual([
      { state: "intent" },
      { state: "confirmed" },
    ]);
    trailing = false;
    expect((await publish(lagging)).pr).toMatchObject({ number: 7, ready: true });
    expect(f.watches).toHaveLength(1);
    expect(f.triggers).toHaveLength(1);
  });

  describe("a ready PR a person put back to draft", () => {
    const refused = async (phase: "pr" | "verify") => {
      f = publicationFixture();
      f.setPr();
      f.options.publication.convergence = { sleep: async () => {} };
      const draftAgain: GithubRequest = async (endpoint, method, body) => {
        const value = (await f.request(endpoint, method, body)) as { head?: { sha: string }; draft?: boolean };
        // pr: the list trails and the first re-read is a draft. verify: only the final read is a draft.
        if (phase === "pr" && endpoint.includes("/pulls?"))
          return (value as unknown as { head: { sha: string } }[]).map((pr) => ({
            ...pr,
            head: { ...pr.head, sha: "b".repeat(40) },
          }));
        if (endpoint.endsWith("/pulls/7")) return { ...value, draft: true };
        return value;
      };
      return publish(draftAgain).catch((error) => error);
    };
    for (const phase of ["pr", "verify"] as const)
      it(`carries a typed refusal through the gateway projection in phase ${phase}, and promotes nothing`, async () => {
        const failure = await refused(phase);
        expect(failure).toMatchObject({
          code: "PR_PUBLICATION_INCOMPLETE",
          details: { retryable: false, partial: { phase, draftRefused: true, prNumber: 7 } },
        });
        const projected = projectPublicationDetails(failure.details);
        expect(publicationFailureHeadline(failure.code, projected)).toContain("put the PR back to draft");
        expect(publicationRecoveryAction(failure.code, projected)).toContain("Ask the person");
        expect(f.calls.filter((call) => call.endpoint === "graphql")).toEqual([]);
        // The follow exists only when the refusal came after it was reconciled.
        expect(f.watches).toHaveLength(phase === "pr" ? 0 : 1);
      });

    it("keeps a draft this publication promoted a retryable result, without the refusal flag", async () => {
      f = publicationFixture();
      f.setPr(true);
      f.options.publication.convergence = { sleep: async () => {} };
      // The promotion is written; the final read still shows the draft.
      const late: GithubRequest = async (endpoint, method, body) => {
        const value = (await f.request(endpoint, method, body)) as { draft?: boolean };
        return endpoint.endsWith("/pulls/7") ? { ...value, draft: true } : value;
      };
      const failure = await publish(late).catch((error) => error);
      expect(failure).toMatchObject({ code: "PR_PUBLICATION_INCOMPLETE", details: { retryable: true } });
      expect(failure.message).toContain("still draft");
      expect(failure.details.partial.draftRefused).toBeUndefined();
      expect(publicationRecoveryAction(failure.code, projectPublicationDetails(failure.details))).toContain("rerun");
      expect(f.calls.filter((call) => call.endpoint === "graphql")).toHaveLength(1);
    });
  });

  it("names a PR the publication just created even when its head never converges", async () => {
    f = publicationFixture();
    f.options.publication.convergence = { sleep: async () => {} };
    const lagging: GithubRequest = async (endpoint, method, body) => {
      const value = (await f.request(endpoint, method, body)) as { head?: { sha: string } };
      const trails = { ...value, head: { ...value.head, sha: "b".repeat(40) } };
      if ((endpoint.endsWith("/pulls") && method === "POST") || endpoint.endsWith("/pulls/7")) return trails;
      return value;
    };
    const failure = await publish(lagging).catch((error) => error);
    expect(failure).toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
      details: { partial: { phase: "pr", prNumber: 7, refPublished: true } },
    });
    expect(f.watches).toHaveLength(0);
  });

  it("says in the result whether the description names the published head, and never rewrites it", async () => {
    f = publicationFixture();
    const created = await publish();
    expect(created.pr).toMatchObject({ reused: false, bodyHead: "current" });
    f.pr()!.body = `Earlier.\n\nPublication: Git Data API via ravi pr publish; head ${"c".repeat(40)}. No git push.`;
    const reused = await publish();
    expect(reused.pr).toMatchObject({ reused: true, bodyHead: "stale" });
    expect(f.pr()!.body).toContain("c".repeat(40));
    expect(mutations().filter((call) => call.endpoint.endsWith("/pulls/7"))).toEqual([]);
    f.pr()!.body = "written by a person";
    expect((await publish()).pr).toMatchObject({ bodyHead: "unmarked" });
    expect(f.pr()!.body).toBe("written by a person");
  });

  for (const phase of ["follow", "verify"]) {
    it("never journals completion when polling pauses during " + phase, async () => {
      f = publicationFixture();
      const pause = () => {
        f.watches[0]!.lastErrorCode = "WATCH_STATE_IO";
      };
      if (phase === "follow")
        f.options.publication.verifyFollow = async () => {
          pause();
        };
      const request: GithubRequest = async (endpoint, method, body) => {
        const result = await f.request(endpoint, method, body);
        if (phase === "verify" && endpoint.includes("/check-runs?")) pause();
        return result;
      };
      const failure = await publish(request).catch((error) => error);
      expect(failure).toMatchObject({
        code: "PR_PUBLICATION_INCOMPLETE",
        details: { partial: { phase, localPollingPaused: true, prNumber: 7 } },
      });
      expect(publicationRecoveryAction(failure.code, projectPublicationDetails(failure.details))).toContain(
        "dist/bundle/watch-local-state.md",
      );
      expect(f.db.query("SELECT phase FROM pr_publication_events WHERE phase='complete'").all()).toEqual([]);
      f.watches[0]!.lastErrorCode = null;
      f.options.publication.verifyFollow = async () => {};
      expect((await publish()).pr).toMatchObject({ ready: true, reused: true });
      expect(f.watches).toHaveLength(1);
      expect(f.triggers).toHaveLength(1);
    });
  }

  it("repairs a partial follow while preserving the existing PR's title and body", async () => {
    f = publicationFixture();
    f.options.publication.verifyFollow = async () => {
      throw new Error("runner unavailable");
    };
    await expect(publish()).rejects.toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
      details: { partial: { phase: "follow", refPublished: true, prNumber: 7 } },
    });
    f.pr()!.title = "human edit";
    f.pr()!.body = "human review context";
    f.pr()!.draft = true;
    f.options.publication.verifyFollow = async () => {};
    const result = await publish();
    expect(result.pr).toMatchObject({ reused: true, ready: true });
    expect(f.pr()).toMatchObject({ title: "human edit", body: "human review context" });
    expect(f.triggers).toHaveLength(1);
  });

  it("says what stopped the follow, and the command that completes it, instead of a bare rerun", async () => {
    f = publicationFixture();
    f.options.publication.verifyFollow = async () => {
      throw new Error("runner unavailable");
    };
    const failure = await publish().catch((error) => error);
    expect(failure).toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
      details: { retryable: true, cause: "Error: runner unavailable" },
    });
    expect(failure.message).toContain("follow phase");
    expect(failure.message).toContain("runner unavailable");
    expect(failure.details.suggestedAction).toContain("ravi pr publish --repo");
    expect(failure.details.suggestedAction).toContain("--expect-sha");
    const journaled = f.db
      .query("SELECT detail_json FROM pr_publication_events WHERE phase='follow' AND state='uncertain'")
      .all() as Array<{ detail_json: string }>;
    expect(JSON.parse(journaled.at(-1)!.detail_json)).toMatchObject({ cause: "Error: runner unavailable" });
  });

  it("does not present a policy refusal of the follow as a transient fault to rerun", async () => {
    f = publicationFixture();
    f.options.publication.verifyFollow = async () => {
      throw new CliExpectedError(
        "trigger cannot be written in a turn limited below the agent's authority.",
        "PERMISSION_DENIED",
        1,
        "Ask the operator to set it up.",
        { automationHold: "held-relay" },
      );
    };
    const failure = await publish().catch((error) => error);
    expect(failure).toMatchObject({
      code: "PERMISSION_DENIED",
      details: {
        retryable: false,
        cause: "trigger cannot be written in a turn limited below the agent's authority.",
        suggestedAction: "Ask the operator to set it up.",
        // The guard's cause travels, so a remote caller reads its fixed advice.
        automationHold: "held-relay",
        partial: { phase: "follow", refPublished: true, prNumber: 7 },
      },
    });
    expect(failure.message).toContain("turn limited below the agent's authority");
  });

  it("forwards only a cause of the automation guard that the source names, so a remote caller never reads an invented one", async () => {
    f = publicationFixture();
    f.options.publication.verifyFollow = async () => {
      throw new CliExpectedError(
        "trigger cannot be written in a turn limited below the agent's authority.",
        "PERMISSION_DENIED",
        1,
        "Ask the operator to set it up.",
        { automationHold: "not-a-cause-the-source-knows" },
      );
    };
    const failure = await publish().catch((error) => error);
    expect(failure).toMatchObject({ code: "PERMISSION_DENIED", details: { retryable: false } });
    expect(failure.details.automationHold).toBeUndefined();
  });

  it("refuses an advanced ref and never uses force", async () => {
    f = publicationFixture();
    const prepared = await preparePublication(f.input(), f.request);
    const other = f.git(["rev-parse", "dev"]).toString().trim();
    f.git(["update-ref", "refs/heads/fix/publish", other], undefined, f.remote);
    await expect(executePublication(prepared, f.request, f.options)).rejects.toMatchObject({
      code: "REMOTE_REF_CHANGED",
    });
    expect(remoteHead()).toBe(other);
  });

  it("a branch that moves between the ref read and the push is refused by git, never forced", async () => {
    f = publicationFixture();
    const prepared = await preparePublication(f.input(), f.request);
    // Another commit lands on the remote branch while the hook runs: a plain push is not a fast-forward.
    const elsewhere = f
      .git(["commit-tree", "-p", "dev", "-m", "elsewhere", `${f.tree()}`])
      .toString()
      .trim();
    f.git(["push", "-q", f.remote, `${elsewhere}:refs/heads/side`]);
    localHook(`git -C "${f.remote}" update-ref refs/heads/fix/publish ${elsewhere}\nexit 0\n`);
    const error = await executePublication(prepared, f.request, f.options).catch((caught) => caught);
    expect(error).toMatchObject({ code: "REMOTE_REF_CHANGED", details: { partial: { phase: "ref" } } });
    expect(remoteHead()).toBe(elsewhere);
    expect(f.pr()).toBeNull();
  });

  it("blocks a revoked authorization before upload and protects expected SHA", async () => {
    f = publicationFixture();
    await expect(preparePublication({ ...f.input(), expectSha: "f".repeat(40) }, f.request)).rejects.toMatchObject({
      code: "LOCAL_HEAD_CHANGED",
    });
    const prepared = await preparePublication(f.input(), f.request);
    await expect(
      executePublication(prepared, f.request, {
        ...f.options,
        authorize: () => {
          throw new ContractError("pr publish", "PERMISSION_DENIED", "denied", 1, {
            ...errorDiagnostic("denied", { operation: "pr publish" }),
            ...{},
          });
        },
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(mutations()).toHaveLength(0);
    expect(f.db.query("SELECT name FROM sqlite_master WHERE type='table'").all()).toHaveLength(0);
  });

  it("rethrows an ended context before the push without pushing or journaling it confirmed", async () => {
    f = publicationFixture();
    const prepared = await preparePublication(f.input(), f.request);
    let checks = 0;
    await expect(
      executePublication(prepared, f.request, {
        ...f.options,
        // Live for the start of execution, ended right before the push.
        authorize: () => {
          if (checks++ >= 1)
            throw new ContractError("pr publish", "RUNTIME_CONTEXT_INACTIVE", "context no longer live", 1, {
              ...errorDiagnostic("context no longer live", { operation: "pr publish" }),
            });
        },
      }),
    ).rejects.toMatchObject({ code: "RUNTIME_CONTEXT_INACTIVE" });
    expect(remoteHead()).toBeNull();
    const confirmed = f.db
      .query("SELECT phase FROM pr_publication_events WHERE phase = 'ref' AND state = 'confirmed'")
      .all();
    expect(confirmed).toHaveLength(0);
  });

  it("does not trust Git replacement refs: the pushed commit is the real one", async () => {
    f = publicationFixture();
    f.git(["replace", f.sha(), f.git(["rev-parse", "dev"]).toString().trim()]);
    await publish();
    expect(f.git(["--no-replace-objects", "cat-file", "commit", f.sha()], undefined, f.remote).toString()).toContain(
      "change",
    );
  });

  it("pushes the expected commit even when a local tag is named like its SHA", async () => {
    f = publicationFixture();
    const expected = f.sha();
    const other = f.git(["rev-parse", "dev"]).toString().trim();
    f.git(["tag", expected, other]);
    await publish();
    expect(remoteHead()).toBe(expected);
  });

  it("refuses repository Git config that rewrites or proxies the push, before any write", async () => {
    for (const [key, value] of [
      ["url.https://example.invalid/.pushInsteadOf", "https://github.com/"],
      ["http.https://github.com/.proxy", "http://127.0.0.1:9"],
      ["include.path", "/dev/null"],
      ["remote.https://github.com/o/r.git.pushurl", "https://example.invalid/other.git"],
    ]) {
      f = publicationFixture();
      f.git(["config", key!, value!]);
      await expect(publish()).rejects.toMatchObject({ code: "LOCAL_GIT_CONFIG_REFUSED" });
      expect(remoteHead()).toBeNull();
      expect(mutations()).toHaveLength(0);
      f.close();
    }
    f = publicationFixture();
  });

  it("says nothing in the PR description about the hook: git's output already carries it", async () => {
    f = publicationFixture();
    localHook("exit 0\n");
    await publish();
    expect(f.pr()!.body).toContain(`Publication: ravi pr publish; head ${f.sha()}.`);
    expect(f.pr()!.body).not.toContain("hook");
  });

  it("an exit-0 push whose branch already moved on (A to B, then C) is uncertain, stops before the PR and never forces", async () => {
    f = publicationFixture();
    const a = f.git(["rev-parse", "dev"]).toString().trim();
    f.git(["push", "-q", f.remote, `${a}:refs/heads/fix/publish`]);
    const b = f.sha();
    // C is another writer's fast-forward on top of B, already on the remote under another name.
    const c = f.git(["commit-tree", "-p", b, "-m", "another writer", f.tree()]).toString().trim();
    f.git(["push", "-q", f.remote, `${c}:refs/heads/elsewhere`]);
    let reads = 0;
    const racing: GithubRequest = async (endpoint, method, body) => {
      // The second read of the branch is the confirmation right after the push: C landed in between.
      if (method === "GET" && endpoint.includes("/git/ref/heads/fix") && ++reads === 2)
        f.git(["update-ref", "refs/heads/fix/publish", c], undefined, f.remote);
      return await f.request(endpoint, method, body);
    };
    const prepared = await preparePublication(f.input(), f.request);
    expect(prepared.plan.remoteSha).toBe(a);
    const error = await executePublication(prepared, racing, f.options).catch((caught) => caught);
    expect(error).toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
      details: { retryable: true, partial: { phase: "ref", refPublished: true, uncertain: true } },
    });
    expect(error.message).toContain(c.slice(0, 12));
    expect(f.pr()).toBeNull();
    const rows = f.db.query("SELECT state FROM pr_publication_events WHERE phase = 'ref'").all() as { state: string }[];
    expect(rows.map((row) => row.state)).toEqual(["intent", "uncertain"]);
    // The rerun sees C, which the local B does not contain: it refuses, and the branch stays at C.
    await expect(publish()).rejects.toMatchObject({ code: "NON_FAST_FORWARD" });
    expect(remoteHead()).toBe(c);
  });

  it("a deadline while confirming the push keeps PUBLICATION_TIMEOUT, with the push uncertain", async () => {
    f = publicationFixture();
    let reads = 0;
    const slow: GithubRequest = async (endpoint, method, body) => {
      if (method === "GET" && endpoint.includes("/git/ref/heads/fix") && ++reads === 2)
        throw prError("PUBLICATION_TIMEOUT", "Publication exceeded its time budget.", { retryable: true });
      return await f.request(endpoint, method, body);
    };
    const prepared = await preparePublication(f.input(), f.request);
    const error = await executePublication(prepared, slow, f.options).catch((caught) => caught);
    expect(error).toMatchObject({
      code: "PUBLICATION_TIMEOUT",
      details: { partial: { phase: "ref", refPublished: true, uncertain: true } },
    });
    expect(f.pr()).toBeNull();
  });

  it("a push whose confirming read fails is uncertain, never failed, and the same command reconciles it", async () => {
    f = publicationFixture();
    let reads = 0;
    // The first read of the branch is the pre-push check; the second, right after the push, is refused.
    const flaky: GithubRequest = async (endpoint, method, body) => {
      if (method === "GET" && endpoint.includes("/git/ref/heads/fix") && ++reads === 2) throw new GithubError(403);
      return await f.request(endpoint, method, body);
    };
    const prepared = await preparePublication(f.input(), f.request);
    const error = await executePublication(prepared, flaky, f.options).catch((caught) => caught);
    expect(error).toMatchObject({
      code: "PR_PUBLICATION_INCOMPLETE",
      details: { retryable: true, partial: { phase: "ref", refPublished: true, uncertain: true } },
    });
    expect(error.message).toContain("same arguments and --expect-sha");
    expect(remoteHead()).toBe(f.sha());
    expect(f.pr()).toBeNull();
    const rows = f.db.query("SELECT state FROM pr_publication_events WHERE phase = 'ref'").all() as { state: string }[];
    expect(rows.map((row) => row.state)).toEqual(["intent", "uncertain"]);
    const again = await publish();
    expect(again.remoteSha).toBe(f.sha());
    expect(f.calls.filter((call) => call.endpoint.endsWith("/pulls") && call.method === "POST")).toHaveLength(1);
  });

  it("keeps the end of git's output, where the reason is, for a long refusal", async () => {
    f = publicationFixture();
    const progress = Array.from({ length: 200 }, (_, i) => `remote: progress line ${i} ${"x".repeat(30)}`);
    const hook = join(f.remote, "hooks", "pre-receive");
    writeFileSync(
      hook,
      `#!/bin/sh\ncat <<'EOF' >&2\n${progress.join("\n")}\nGH013: rule violation at the end\nEOF\nexit 1\n`,
    );
    chmodSync(hook, 0o755);
    const error = await publish().catch((caught) => caught);
    expect(error).toMatchObject({ code: "GIT_PUSH_FAILED" });
    expect(error.details.cause).toContain("GH013: rule violation at the end");
    // The first progress lines are cut; redaction markers can make the kept end a little longer than 1,500.
    expect(error.details.cause).not.toContain("progress line 0 ");
    expect(error.details.cause.length).toBeLessThan(2_000);
    expect(error.message).toContain("GH013");
  });
});

describe("commit identity guard", () => {
  const withIdentity = (author: string, committer: string) => {
    f.git([
      "-c",
      "user.name=c",
      "-c",
      `user.email=${committer}`,
      "commit",
      "--allow-empty",
      "-m",
      "identity case",
      `--author=a <${author}>`,
    ]);
  };

  it.each([
    ["author", "r@x", "ok@example.test"],
    ["committer", "ok@example.test", "r@x"],
  ])("refuses a bad %s e-mail alone, naming the role, before any remote write", async (role, author, committer) => {
    f = publicationFixture();
    withIdentity(author, committer);
    f.calls.length = 0;
    await expect(publish()).rejects.toMatchObject({
      code: "COMMIT_IDENTITY_INVALID",
      details: { identityRole: role, actualSha: f.sha() },
    });
    expect(f.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });

  const commitOk = (message: string) =>
    f.git([
      "-c",
      "user.name=c",
      "-c",
      "user.email=ok@example.test",
      "commit",
      "--allow-empty",
      "-m",
      message,
      "--author=a <ok@example.test>",
    ]);

  it.each([
    ["the top commit", 0],
    ["an ancestor under a valid top commit", 1],
  ])(
    "names no git command for %s; redoing the commits and preparing with the new SHA is accepted",
    async (_name, above) => {
      f = publicationFixture();
      const base = f.git(["rev-parse", "dev"]).toString().trim();
      withIdentity("leak@x", "leak@x");
      for (let i = 0; i < above; i++) commitOk(`above ${i}`);
      const oldSha = f.sha();
      f.calls.length = 0;
      const refused = await publish().catch((error) => error);
      expect(refused.code).toBe("COMMIT_IDENTITY_INVALID");
      expect(f.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
      expect(publicationRecoveryAction("COMMIT_IDENTITY_INVALID")).toBe(COMMIT_IDENTITY_RECOVERY_ACTION);
      expect(refused.details.suggestedAction).toBe(COMMIT_IDENTITY_RECOVERY_ACTION);
      const text = `${refused.message} ${refused.details.suggestedAction}`;
      expect(text).not.toContain("leak@x");
      for (const word of ["checkout", "amend", "rebase", "allow-empty", "reset-author", "git "])
        expect(text, word).not.toContain(word);
      expect(refused.message).toContain("author and committer");
      expect(refused.details.suggestedAction).toContain("--expect-sha");
      expect(text.length).toBeLessThan(400);
      // redo the commits with a real identity, however the person does it
      f.git(["reset", "--hard", base]);
      commitOk("identity case");
      for (let i = 0; i < above; i++) commitOk(`above ${i}`);
      const newSha = f.sha();
      expect(newSha).not.toBe(oldSha);
      await expect(preparePublication({ ...f.input(), expectSha: oldSha }, f.request)).rejects.toMatchObject({
        code: "LOCAL_HEAD_CHANGED",
      });
      await expect(preparePublication({ ...f.input(), expectSha: newSha }, f.request)).resolves.toBeDefined();
    },
  );

  it("with two bad commits, each refusal names the first one still bad until both are redone, then the new SHA prepares", async () => {
    f = publicationFixture();
    const base = f.git(["rev-parse", "dev"]).toString().trim();
    withIdentity("leak@x", "ok@example.test"); // A: bad author
    const a = f.sha();
    withIdentity("ok@example.test", "leak@x"); // H on top of A: bad committer
    const h = f.sha();
    const first = await publish().catch((error) => error);
    expect(first.details.actualSha).toBe(h);
    expect(first.details.identityRole).toBeUndefined(); // roles differ across commits: the headline says author and/or committer
    expect(first.message).toContain(h.slice(0, 12));
    expect(first.message).toContain(a.slice(0, 12));
    // redo only the top one
    f.git(["reset", "--hard", a]);
    commitOk("redone top");
    const second = await publish().catch((error) => error);
    expect(second.code).toBe("COMMIT_IDENTITY_INVALID");
    expect(second.details.actualSha).toBe(a);
    expect(second.details.identityRole).toBe("author");
    expect(second.message).toContain(a.slice(0, 12));
    expect(second.message).not.toContain(h.slice(0, 12));
    // redo both
    f.git(["reset", "--hard", base]);
    commitOk("redone A");
    commitOk("redone top");
    await expect(preparePublication({ ...f.input(), expectSha: f.sha() }, f.request)).resolves.toBeDefined();
  });

  it("lists up to three refused commits and counts the rest, inside the 400 character limit", async () => {
    f = publicationFixture();
    for (let i = 0; i < 5; i++) withIdentity("leak@x", "ok@example.test");
    const refused = await publish().catch((error) => error);
    expect(refused.message).toContain("and 2 more");
    expect(refused.message).toContain("author e-mail");
    expect(refused.details.identityRole).toBe("author");
    expect(refused.message.length + refused.details.suggestedAction.length).toBeLessThan(400);
  });

  it("accepts noreply bot addresses", async () => {
    f = publicationFixture();
    const bot = "286731866+ravi-in-git[bot]@users.noreply.github.com";
    withIdentity(bot, bot);
    await expect(publish()).resolves.toBeDefined();
  });
});

describe("publication recovery copy", () => {
  const generic = publicationRecoveryAction("SOMETHING_NEW");

  it("gives each known code its own next step and headline", () => {
    // The known codes stay; a new code with its own step does not break this (review N2 of #1245).
    expect(PUBLICATION_RECOVERY_CODES).toEqual(
      expect.arrayContaining([
        "GIT_OBJECT_MISMATCH",
        "NON_FAST_FORWARD",
        "REMOTE_REF_CHANGED",
        "FOLLOW_RUNTIME_UNAVAILABLE",
        "PUBLICATION_TIMEOUT",
        "PR_PUBLICATION_INCOMPLETE",
        "PUBLICATION_REQUEST_TIMEOUT",
        "PUBLICATION_AUDIT_FAILED",
        "CONTEXT_EXPIRED",
        "GITHUB_SECRET_DETECTED",
        "LOCAL_HEAD_CHANGED",
        "PUBLICATION_LIMIT",
        "GIT_FORMAT_UNSUPPORTED",
        "COMMIT_IDENTITY_INVALID",
        "PUBLICATION_BUSY",
        "RUNTIME_CONTEXT_INACTIVE",
        "PUBLICATION_RESPONSE_TOO_LARGE",
        "WORKTREE_DIRTY",
        "PR_CONFLICT",
      ]),
    );
    for (const code of PUBLICATION_RECOVERY_CODES) {
      expect(publicationRecoveryAction(code), code).not.toBe(generic);
      expect(publicationFailureHeadline(code), code).toBeString();
    }
  });

  it("reads an object key that is not a code as unknown", () => {
    for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(publicationRecoveryAction(key)).toBe(generic);
    }
  });
});
