import { z } from "zod";
import { ContractError } from "../cli/agent-contract.js";
import { CliExpectedError } from "../cli/expected-error.js";
import { isAutomationHoldCause } from "../permissions/source/hold.js";
import { logger } from "../utils/logger.js";
import { assertPublicationProducer, publishGhPr, type GhPrPublicationDeps } from "../hooks/gh-pr-publish.js";
import type { GhWatchFollowContext } from "../hooks/gh-watch.js";
import { publicationBudgetMs, publicationTimeoutError } from "./budget.js";
import { planSchema, prError, REPO, SHA, type PublicationPhase } from "./contracts.js";
import { LocalGit, planPush } from "./git.js";
import {
  commitSchema,
  findPublicationPr,
  GithubError,
  optionalRequest,
  parseGithub,
  readRef,
  type GithubRequest,
} from "./github.js";
import { openPublicationJournal, type PublicationJournal } from "./journal.js";
import { resolvePublicationFollowContext } from "./context.js";

export interface PublicationInput {
  cwd: string;
  repo: string;
  base: string;
  title?: string;
  body?: string;
  expectSha?: string;
  context: GhWatchFollowContext;
  /** Where the push goes; defaults to the repository on github.com. Tests point it at a local bare repository. */
  pushUrl?: string;
}
export async function preparePublication(
  input: PublicationInput,
  request: GithubRequest,
  git = new LocalGit(input.cwd),
) {
  if (!REPO.test(input.repo) || !input.base || (input.expectSha !== undefined && !SHA.test(input.expectSha)))
    throw prError("USAGE_ERROR", "Provide --repo owner/repo, --base branch and optionally a full --expect-sha.", {}, 2);
  const followContext = resolvePublicationFollowContext(input.context);
  // The repository's own transport config is refused before any command that reads its history.
  await git.refuseLocalTransportConfig();
  const snapshot = await git.snapshot(input.repo);
  await git.run(["check-ref-format", `refs/heads/${input.base}`]);
  if (input.expectSha && snapshot.sha !== input.expectSha)
    throw prError("LOCAL_HEAD_CHANGED", "Local HEAD differs from --expect-sha.", {
      expectedSha: input.expectSha,
      actualSha: snapshot.sha,
    });
  const metadata = parseGithub(
    z.object({ full_name: z.string().regex(REPO), default_branch: z.string() }),
    await request(`repos/${input.repo}`, "GET"),
  );
  if (metadata.full_name.toLowerCase() !== input.repo.toLowerCase())
    throw prError("REPOSITORY_MISMATCH", "GitHub resolved a different repository.");
  const repo = metadata.full_name;
  if (snapshot.head === input.base || snapshot.head === metadata.default_branch)
    throw prError("PROTECTED_PUBLICATION_HEAD", "Publish a work branch distinct from the base and default branch.");
  const baseSha = await readRef(request, repo, input.base);
  if (!baseSha) throw prError("BASE_NOT_FOUND", "The requested base branch does not exist.");
  const remoteSha = await readRef(request, repo, snapshot.head);
  if (remoteSha && remoteSha !== snapshot.sha && !(await git.isAncestor(remoteSha, snapshot.sha)))
    throw prError(
      "NON_FAST_FORWARD",
      "The remote branch is not an ancestor of local HEAD. Integrate it or select another branch.",
    );
  const existing = await findPublicationPr(request, repo, snapshot.head, input.base);
  if (!existing && (!input.title?.trim() || !input.body?.trim()))
    throw prError("USAGE_ERROR", "A new PR requires --title and --body-file.", {}, 2);
  if ((input.title?.length ?? 0) > 256 || (input.body?.length ?? 0) > 60_000)
    throw prError("USAGE_ERROR", "PR title or body exceeds the publication limit.", {}, 2);
  // The local tracking ref of the base usually holds the history a branch was cut from; it is excluded only when
  // the selected repository answers that it holds that commit, never on the local ref's own word.
  const trackedBase = (
    await git.run(["rev-parse", "--verify", "-q", `refs/remotes/origin/${input.base}^{commit}`], true)
  ).stdout
    .toString("utf8")
    .trim();
  const trackedKnown =
    SHA.test(trackedBase) && trackedBase !== baseSha
      ? (await optionalRequest(request, `repos/${repo}/git/commits/${trackedBase}`)) !== null
      : false;
  const planned = await planPush(git, snapshot.sha, [remoteSha, baseSha, trackedKnown ? trackedBase : null]);
  const plan = planSchema.parse({
    repo,
    head: snapshot.head,
    base: input.base,
    localSha: snapshot.sha,
    treeSha: snapshot.tree,
    remoteSha,
    commitCount: planned.commits.length,
    objectCount: planned.objectCount,
    uploadBytes: planned.uploadBytes,
    refAction: remoteSha === snapshot.sha ? "reuse" : remoteSha ? "advance" : "create",
    prAction: existing ? (existing.draft ? "ready" : "reuse") : "create",
    prNumber: existing?.number ?? null,
    replySession: followContext.sessionName ?? followContext.sessionKey ?? "",
    followAction: "reconcile",
  });
  return { input: { ...input, repo }, plan, git };
}
export type PreparedPublication = Awaited<ReturnType<typeof preparePublication>>;

async function readChecks(request: GithubRequest, repo: string, sha: string) {
  const status = parseGithub(
    z.object({ state: z.enum(["pending", "success", "failure"]), total_count: z.number().int().nonnegative() }),
    await request(`repos/${repo}/commits/${sha}/status`, "GET"),
  );
  let count = 0;
  let expected: number | undefined;
  let pending = status.total_count > 0 && status.state === "pending";
  let failed = status.total_count > 0 && status.state === "failure";
  for (let page = 1; page <= 10; page++) {
    const checks = parseGithub(
      z.object({
        total_count: z.number().int().nonnegative(),
        check_runs: z
          .array(
            z.object({
              head_sha: z.string().regex(SHA),
              status: z.enum(["queued", "in_progress", "completed", "waiting", "requested", "pending"]),
              conclusion: z.string().nullable(),
            }),
          )
          .max(100),
      }),
      await request(`repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`, "GET"),
    );
    expected ??= checks.total_count;
    if (expected !== checks.total_count || checks.check_runs.some((check) => check.head_sha !== sha))
      throw prError("GITHUB_RESPONSE_INVALID", "CI evidence changed during pagination; retry publication.", {
        retryable: true,
      });
    for (const check of checks.check_runs) {
      pending ||= check.status !== "completed" || check.conclusion === null;
      failed ||=
        check.status === "completed" &&
        check.conclusion !== null &&
        !["success", "neutral", "skipped"].includes(check.conclusion);
    }
    count += checks.check_runs.length;
    if (count === expected)
      return {
        state: failed
          ? ("failure" as const)
          : pending || count + status.total_count === 0
            ? ("pending" as const)
            : ("success" as const),
        count: count + status.total_count,
      };
    if (!checks.check_runs.length || count > expected) break;
  }
  throw prError("GITHUB_RESPONSE_INVALID", "CI snapshot is incomplete; retry publication.", { retryable: true });
}

export async function executePublication(
  prepared: PreparedPublication,
  request: GithubRequest,
  options: {
    authorize: () => void;
    provenance: Record<string, string | null>;
    journal?: (plan: PreparedPublication["plan"], provenance: Record<string, string | null>) => PublicationJournal;
    publication?: Omit<
      GhPrPublicationDeps,
      "request" | "phase" | "onPr" | "onPrObserved" | "knownReady" | "beforeFollow" | "afterFollow"
    >;
  },
) {
  const { input, plan, git } = prepared;
  try {
    options.authorize();
  } catch (error) {
    // The budget ended between the preflight and the first write: nothing was uploaded and the totals are known.
    if (error instanceof ContractError && error.code === "PUBLICATION_TIMEOUT")
      throw publicationTimeoutError(
        {
          phase: "preflight",
          budgetMs: publicationBudgetMs(plan.uploadBytes),
          objectsUploaded: 0,
          objectCount: plan.objectCount,
          bytesUploaded: 0,
          uploadBytes: plan.uploadBytes,
        },
        error.details,
      );
    throw error;
  }
  const journal = (options.journal ?? openPublicationJournal)(plan, options.provenance);
  const partial = {
    publicationId: journal.publicationId,
    attemptId: journal.attemptId,
    phase: "preflight" as PublicationPhase,
    repo: plan.repo,
    head: plan.head,
    localSha: plan.localSha,
    refPublished: plan.remoteSha === plan.localSha,
    prNumber: plan.prNumber,
    uncertain: false,
  };
  const auditedRequest: GithubRequest = async (endpoint, method, body) => {
    if (method === "GET") return await request(endpoint, method, body);
    options.authorize();
    resolvePublicationFollowContext(input.context);
    journal.record(partial.phase, "intent", partial.phase === "ref" ? { sha: plan.localSha } : {});
    partial.uncertain = true;
    const result = await request(endpoint, method, body);
    journal.record(partial.phase, "confirmed", partial.phase === "ref" ? { sha: plan.localSha } : {});
    partial.uncertain = false;
    return result;
  };
  const verifyCommit = async () => {
    const remote = parseGithub(commitSchema, await request(`repos/${plan.repo}/git/commits/${plan.localSha}`, "GET"));
    if (remote.sha !== plan.localSha || remote.tree.sha !== plan.treeSha)
      throw prError("GIT_OBJECT_MISMATCH", "Uploaded commit/tree does not match local HEAD.", {
        expectedSha: plan.localSha,
        actualSha: remote.sha,
        objectType: "commit",
      });
  };
  try {
    resolvePublicationFollowContext(input.context);
    partial.phase = "ref";
    const current = await git.snapshot(plan.repo);
    if (current.sha !== plan.localSha || current.head !== plan.head)
      throw prError("LOCAL_HEAD_CHANGED", "Local branch or HEAD changed before the push.");
    const remoteSha = await readRef(request, plan.repo, plan.head);
    if (remoteSha !== plan.localSha) {
      if (remoteSha !== plan.remoteSha)
        throw prError("REMOTE_REF_CHANGED", "Remote branch changed during publication; nothing was pushed.");
      // One ordinary push sends every missing object in one pack and moves the branch, never forced; the
      // repository's pre-push hook runs. No GitHub call per object.
      await git.refuseLocalTransportConfig();
      options.authorize();
      resolvePublicationFollowContext(input.context);
      journal.record("ref", "intent", { sha: plan.localSha });
      partial.uncertain = true;
      const pushed = await git.push(input.pushUrl ?? `https://github.com/${plan.repo}.git`, plan.localSha, plan.head);
      // The remote ref decides, never the exit code alone: a push is confirmed only by GitHub's branch at the SHA.
      // After git exited 0, a read that fails or shows another commit leaves the push uncertain, never "failed":
      // the publication stops before the PR, and the same command reconciles it without forcing anything.
      const uncertainPush = (cause: string) => {
        partial.uncertain = true;
        partial.refPublished = pushed.code === 0;
        return prError(
          "PR_PUBLICATION_INCOMPLETE",
          `git push exited ${pushed.code}, but GitHub's branch was not confirmed at ${plan.localSha.slice(0, 12)} (${cause}). Stopped before the PR. Rerun the same ravi pr publish command, with the same arguments and --expect-sha: it reconciles from the same SHA and never forces the branch.`,
          { retryable: true, cause },
        );
      };
      let after: string | null;
      try {
        after = await readRef(request, plan.repo, plan.head);
      } catch (error) {
        // The publication deadline keeps its own code (phase and budget), with the push still uncertain.
        if (error instanceof ContractError && error.code === "PUBLICATION_TIMEOUT") {
          partial.refPublished = pushed.code === 0;
          throw error;
        }
        throw uncertainPush(oneLine(error instanceof Error ? error.message : String(error)));
      }
      if (after !== plan.localSha) {
        if (pushed.code === 0)
          throw uncertainPush(after ? `GitHub's branch is at ${after.slice(0, 12)}` : "GitHub reports no such branch");
        // git refused and the remote ref is not at the SHA: the outcome is known, not uncertain.
        partial.uncertain = false;
        throw pushRefusal(pushed.output, pushed.code, after !== plan.remoteSha);
      }
      partial.refPublished = true;
      journal.record("ref", "confirmed", { sha: plan.localSha });
      partial.uncertain = false;
      partial.refPublished = true;
    }
    await verifyCommit();
    if ((await readRef(request, plan.repo, plan.head)) !== plan.localSha)
      throw prError("REMOTE_REF_CHANGED", "The remote branch moved to another commit before the PR was published.");
    partial.refPublished = true;
    const body = input.body
      ? `${input.body}\n\nPublication: ravi pr publish; head ${plan.localSha}. Validation is described above and in CI.\n`
      : undefined;
    const published = await publishGhPr(
      {
        repo: plan.repo,
        base: plan.base,
        head: plan.head,
        sha: plan.localSha,
        title: input.title,
        body,
        context: input.context,
      },
      {
        ...options.publication,
        request: auditedRequest,
        phase: (phase) => {
          partial.phase = phase;
        },
        // A PR the plan already saw ready: a later draft is a person's decision, not a draft to promote.
        knownReady: plan.prAction === "reuse",
        // The PR is known before its head converges, so an exhausted wait still names it.
        onPrObserved: (pr) => {
          partial.prNumber = pr.number;
        },
        onPr: (pr) => {
          partial.prNumber = pr.number;
          journal.record("pr", "confirmed", { prNumber: pr.number });
          partial.uncertain = false;
        },
        beforeFollow: () => {
          options.authorize();
          journal.record("follow", "intent");
          partial.uncertain = true;
        },
        afterFollow: () => {
          journal.record("follow", "confirmed");
          partial.uncertain = false;
        },
      },
    );
    const checks = await readChecks(request, plan.repo, plan.localSha);
    await verifyCommit();
    if ((await readRef(request, plan.repo, plan.head)) !== plan.localSha)
      throw prError("REMOTE_REF_CHANGED", "The remote head changed during final verification.");
    if ((await git.text(["rev-parse", "HEAD"])) !== plan.localSha)
      throw prError("LOCAL_HEAD_CHANGED", "Local HEAD changed during final verification.");
    const followContext = resolvePublicationFollowContext(input.context);
    assertPublicationProducer(plan.repo, published.follow, options.publication?.follow?.listWatches);
    journal.record("complete", "confirmed", {
      prNumber: published.number,
      sha: plan.localSha,
      watchId: published.follow.watchId!,
      ciWatchId: published.follow.ciWatchId!,
      triggerId: published.follow.triggerId!,
      checksState: checks.state,
      checksCount: checks.count,
    });
    return {
      publicationId: journal.publicationId,
      attemptId: journal.attemptId,
      repo: plan.repo,
      base: plan.base,
      head: plan.head,
      localSha: plan.localSha,
      remoteSha: plan.localSha,
      treeSha: plan.treeSha,
      pr: {
        number: published.number,
        url: published.url,
        reused: published.reused,
        ready: true as const,
        bodyHead: published.bodyHead,
      },
      follow: {
        watchId: published.follow.watchId!,
        ciWatchId: published.follow.ciWatchId!,
        triggerId: published.follow.triggerId!,
        replySession: followContext.sessionName ?? followContext.sessionKey ?? "",
        verifiedAt: new Date().toISOString(),
      },
      checks,
    };
  } catch (error) {
    const failure =
      error instanceof ContractError
        ? error.code === "PUBLICATION_TIMEOUT"
          ? publicationTimeoutError({
              phase: partial.phase,
              budgetMs: publicationBudgetMs(plan.uploadBytes),
              objectsUploaded: 0,
              objectCount: partial.phase === "ref" ? null : plan.objectCount,
              bytesUploaded: 0,
              uploadBytes: partial.phase === "ref" ? null : plan.uploadBytes,
            })
          : error
        : error instanceof GithubError
          ? githubRefusal(error, partial.phase)
          : unexpectedPublicationFailure(error, partial.phase, plan);
    // GitHub answered this request with a refusal: nothing was written, so the outcome is known.
    if (error instanceof GithubError && error.definitive) partial.uncertain = false;
    try {
      journal.record(partial.phase, partial.uncertain ? "uncertain" : "failed", {
        errorCode: failure.code,
        refPublished: partial.refPublished,
        prNumber: partial.prNumber,
        // The reason, so a retry loop is never mistaken for a transient fault again.
        ...(typeof failure.details?.cause === "string" ? { cause: failure.details.cause } : {}),
      });
    } catch {
      /* The durable intent remains uncertain; never invent a successful result. */
    }
    // Carry only the typed pause signal into this attempt's verified progress.
    const paused = z.object({ localPollingPaused: z.literal(true) }).safeParse(failure.details?.partial);
    if (failure.code === "PR_PUBLICATION_INCOMPLETE" && paused.success) Object.assign(partial, paused.data);
    // Same for a ready PR a person put back to draft: the typed flag crosses the gateway, the remote text does not.
    const refused = z.object({ draftRefused: z.literal(true) }).safeParse(failure.details?.partial);
    if (failure.code === "PR_PUBLICATION_INCOMPLETE" && refused.success) Object.assign(partial, refused.data);
    throw prError(failure.code, failure.message, { ...failure.details, partial }, failure.exitCode);
  } finally {
    journal.close();
  }
}

const publicationLog = logger.child("pr-publish");

const PUSH_OUTPUT_CHARS = 1_500;

/** Git's output without terminal control sequences: it is the server's or the hook's text, quoted as data. */
function plainOutput(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x1b) {
      // CSI sequence (ESC [ ... final byte in @-~): drop it whole; a lone ESC is dropped alone.
      if (text[i + 1] === "[") {
        i += 2;
        while (i < text.length && (text.charCodeAt(i) < 0x40 || text.charCodeAt(i) > 0x7e)) i++;
      }
      continue;
    }
    if (code === 0x0a || code === 0x09 || (code >= 0x20 && code !== 0x7f)) out += text[i];
  }
  return out.trim();
}

/**
 * A push that did not move the branch. The decision comes from the remote ref, not from the text: a branch that
 * moved to another commit is REMOTE_REF_CHANGED; anything else (the pre-push hook failed, GitHub refused the push,
 * or git exited 0 while GitHub's branch is elsewhere) is GIT_PUSH_FAILED. Git prints the reason last, so the
 * end of the output is what is kept, with a ceiling.
 */
function pushRefusal(output: string, code: number, remoteMoved: boolean): ContractError {
  if (remoteMoved)
    return prError(
      "REMOTE_REF_CHANGED",
      "The remote branch moved to another commit; the push did not land and nothing was forced. Integrate it or choose another branch.",
    );
  // A push-protection refusal prints a link that lets anyone holding it allow the secret: never kept.
  const plain = plainOutput(output).replace(/\S*unblock-secret\S*/g, "[push-protection unblock link removed]");
  const tail = plain.length > PUSH_OUTPUT_CHARS ? `…${plain.slice(-PUSH_OUTPUT_CHARS)}` : plain;
  const cause =
    tail ||
    (code === 0 ? "git push exited 0 but GitHub's branch is not at the commit" : "git push exited without output");
  // The message names the reason, not git's porcelain bookkeeping (`To <url>`, the ref status line, `Done`).
  const reason = cause
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && line !== "Done" && !line.startsWith("To ") && !/^[!=*+ -]\t/.test(line));
  const headline = (reason.length ? reason : cause.split("\n").filter(Boolean)).slice(-3).join(" | ");
  return prError("GIT_PUSH_FAILED", `git push did not move the branch (exit ${code}): ${headline.slice(-400)}`, {
    retryable: false,
    cause,
    suggestedAction:
      "Read the output: if the pre-push hook failed, fix and commit; if GitHub refused the push, fix what it reports. Then rerun ravi pr publish with the new --expect-sha.",
  });
}

/**
 * A request GitHub refused, with what GitHub said. Before 01/12 only "HTTP 422" survived, and a
 * push-protection refusal (a test fixture shaped like a Slack token) read as a repository-rule or
 * credential fault and was retried four times. A secret refusal names the file and the token type;
 * no bypass placeholder ever leaves the GitHub client. The error contract keeps only allowlisted
 * detail fields, so what GitHub said travels in the message and in `cause` (also journaled).
 */
export function githubRefusal(
  error: GithubError,
  phase: PublicationPhase,
  object?: { objectType: string; sha: string; path?: string },
): ContractError {
  const retryable = !error.definitive;
  const githubMessage = error.body.message;
  const where = object ? `${object.objectType} ${object.path ?? object.sha}` : null;
  if (error.secretDetected) {
    const types = error.body.secretTokenTypes;
    const typeText = types.length ? ` (${types.join(", ")})` : "";
    const message = `GitHub push protection refused the ${where ?? "upload"} in the ${phase} phase: a secret was detected${typeText}.`;
    return prError("GITHUB_SECRET_DETECTED", message, {
      retryable: false,
      cause: message,
      status: error.status,
      suggestedAction:
        "Remove the secret from the commit. For a test fixture, build the token-shaped string at runtime (for example by concatenation) so it no longer matches a real token pattern, commit, and rerun ravi pr publish.",
    });
  }
  const said = githubMessage ? `: ${githubMessage}` : "";
  const message = `GitHub refused the publication in the ${phase} phase${where ? ` (${where})` : ""} with HTTP ${error.status}${said}.`;
  return prError("GITHUB_REQUEST_FAILED", message, {
    retryable,
    cause: message,
    status: error.status,
    ...(retryable ? {} : { suggestedAction: "Fix what GitHub reports, commit, and rerun ravi pr publish." }),
  });
}
const CAUSE_LIMIT = 240;

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > CAUSE_LIMIT ? `${flat.slice(0, CAUSE_LIMIT - 1)}…` : flat;
}

/**
 * A failure that is neither a contract error nor a GitHub refusal. It used to
 * become a bare "rerun the same publication" marked retryable, whatever the
 * cause: a refusal that repeats forever (a turn held below the agent's
 * authority, in 24/11) read as a transient fault and its reason was gone from
 * the result, the journal and the log. Say what stopped, whether a rerun can
 * help, and the exact command to run.
 */
function unexpectedPublicationFailure(
  error: unknown,
  phase: PublicationPhase,
  plan: { repo: string; base: string; localSha: string },
): ContractError {
  publicationLog.error("publication stopped by an unexpected failure", { phase, error });
  const rerun = `ravi pr publish --repo ${plan.repo} --base ${plan.base} --expect-sha ${plan.localSha} --json --execute`;
  if (error instanceof CliExpectedError) {
    const cause = oneLine(error.message);
    // A refusal by policy is not a transient fault: repeating the same publication gives the same refusal.
    const denied = error.code === "PERMISSION_DENIED";
    const automationHold = denied ? error.details?.automationHold : undefined;
    return prError(
      denied ? "PERMISSION_DENIED" : "PR_PUBLICATION_INCOMPLETE",
      `Publication stopped in the ${phase} phase: ${cause}`,
      {
        retryable: !denied,
        cause,
        suggestedAction: denied
          ? (error.suggestedAction ?? "Ask the operator to complete the step this turn is not allowed to do.")
          : `Rerun to reconcile the PR and follow: ${rerun}`,
        // The automation guard's cause travels so a remote caller reads its fixed advice.
        ...(isAutomationHoldCause(automationHold) ? { automationHold } : {}),
      },
    );
  }
  const cause = oneLine(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  return prError(
    "PR_PUBLICATION_INCOMPLETE",
    `Publication stopped in the ${phase} phase (${cause}). Rerun the same publication to reconcile its PR and follow.`,
    { retryable: true, cause, suggestedAction: `Rerun to reconcile the PR and follow: ${rerun}` },
  );
}
