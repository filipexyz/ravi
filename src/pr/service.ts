import { z } from "zod";
import { ContractError } from "../cli/agent-contract.js";
import { CliExpectedError } from "../cli/expected-error.js";
import { isAutomationHoldCause } from "../permissions/source/hold.js";
import { logger } from "../utils/logger.js";
import { assertPublicationProducer, publishGhPr, type GhPrPublicationDeps } from "../hooks/gh-pr-publish.js";
import type { GhWatchFollowContext } from "../hooks/gh-watch.js";
import { publicationBudgetMs, publicationTimeoutError } from "./budget.js";
import { planSchema, prError, REPO, SHA, type PublicationPhase } from "./contracts.js";
import { LocalGit, planObjects } from "./git.js";
import {
  commitSchema,
  findPublicationPr,
  GithubError,
  oidSchema,
  parseGithub,
  readRef,
  type GithubRequest,
} from "./github.js";
import { openPublicationJournal, type PublicationJournal } from "./journal.js";
import { concurrencyLimit, PUBLICATION_CONCURRENCY } from "./concurrency.js";
import type { GitObject } from "./git.js";
import { resolvePublicationFollowContext } from "./context.js";

export interface PublicationInput {
  cwd: string;
  repo: string;
  base: string;
  title?: string;
  body?: string;
  expectSha?: string;
  context: GhWatchFollowContext;
}
export async function preparePublication(
  input: PublicationInput,
  request: GithubRequest,
  git = new LocalGit(input.cwd),
  concurrency?: number,
) {
  if (!REPO.test(input.repo) || !input.base || (input.expectSha !== undefined && !SHA.test(input.expectSha)))
    throw prError("USAGE_ERROR", "Provide --repo owner/repo, --base branch and optionally a full --expect-sha.", {}, 2);
  const followContext = resolvePublicationFollowContext(input.context);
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
  if (!(await readRef(request, repo, input.base)))
    throw prError("BASE_NOT_FOUND", "The requested base branch does not exist.");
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
  const objects = await planObjects(git, request, repo, snapshot.sha, concurrency);
  const plan = planSchema.parse({
    repo,
    head: snapshot.head,
    base: input.base,
    localSha: snapshot.sha,
    treeSha: snapshot.tree,
    remoteSha,
    commitCount: objects.filter((object) => object.type === "commit").length,
    objectCount: objects.length,
    uploadBytes: objects.reduce((total, object) => total + object.bytes, 0),
    refAction: remoteSha === snapshot.sha ? "reuse" : remoteSha ? "advance" : "create",
    prAction: existing ? (existing.draft ? "ready" : "reuse") : "create",
    prNumber: existing?.number ?? null,
    replySession: followContext.sessionName ?? followContext.sessionKey ?? "",
    followAction: "reconcile",
  });
  return { input: { ...input, repo }, plan, objects, git };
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
    /** Uploads in flight at once (default PUBLICATION_CONCURRENCY). */
    concurrency?: number;
    /** The whole publication's budget, reported in a timeout (default: the adaptive budget of the upload). */
    budgetMs?: number;
  },
) {
  const { input, plan, git, objects } = prepared;
  const concurrency = options.concurrency ?? PUBLICATION_CONCURRENCY;
  const budgetMs = options.budgetMs ?? publicationBudgetMs(plan.uploadBytes);
  try {
    options.authorize();
  } catch (error) {
    // The budget ended between the preflight and the first write: nothing was uploaded and the totals are known.
    if (error instanceof ContractError && error.code === "PUBLICATION_TIMEOUT")
      throw publicationTimeoutError(
        {
          phase: "preflight",
          budgetMs,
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
  const uploaded = { objects: 0, bytes: 0 };
  let currentObject: { objectType: string; sha: string; path?: string } | undefined;
  // Set when uploads failed: how many, and how many without a definite answer.
  let objectOutcomes: { failed: number; uncertain: number } | undefined;
  const auditedRequest: GithubRequest = async (endpoint, method, body) => {
    if (method === "GET") return await request(endpoint, method, body);
    options.authorize();
    resolvePublicationFollowContext(input.context);
    const detail: Record<string, string> = currentObject ?? (partial.phase === "ref" ? { sha: plan.localSha } : {});
    journal.record(partial.phase, "intent", detail);
    partial.uncertain = true;
    const result = await request(endpoint, method, body);
    journal.record(partial.phase, "confirmed", detail);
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
    partial.phase = "objects";
    // Up to PUBLICATION_CONCURRENCY uploads at once. Each object starts only after every object it names
    // that is also being uploaded was confirmed: blobs before their trees, trees before their commit,
    // parents before children. The order is checked for the whole plan before anything is sent.
    const planned = new Set(objects.map((object) => object.sha));
    const needs = new Map<string, string[]>();
    const listed = new Set<string>();
    for (const object of objects) {
      const before = objectDependencies(object).filter((sha) => planned.has(sha) && sha !== object.sha);
      if (before.some((sha) => !listed.has(sha))) throw new Error("Publication plan is not in dependency order.");
      needs.set(object.sha, before);
      listed.add(object.sha);
    }
    const confirmed = new Map<string, Promise<void>>();
    const limit = concurrencyLimit(concurrency);
    const failures: {
      error: unknown;
      object: { objectType: string; sha: string; path?: string };
      uncertain: boolean;
    }[] = [];
    const upload = async (object: (typeof objects)[number]) => {
      const detail = { objectType: object.type, sha: object.sha, ...(object.path ? { path: object.path } : {}) };
      let started = false;
      try {
        // After the first failure no upload starts; the ones already sent finish.
        if (failures.length) return;
        options.authorize();
        resolvePublicationFollowContext(input.context);
        journal.record("objects", "intent", detail);
        started = true;
        const plural = object.type === "tree" ? "trees" : `${object.type}s`;
        const created = parseGithub(
          oidSchema,
          await request(`repos/${plan.repo}/git/${plural}`, "POST", object.payload),
        );
        // GitHub answered: whatever follows, the outcome of this request is known.
        started = false;
        if (created.sha !== object.sha)
          throw prError(
            "GIT_OBJECT_MISMATCH",
            "GitHub created an object with a different SHA. The branch has not been moved.",
            { objectType: object.type, expectedSha: object.sha, actualSha: created.sha },
          );
        journal.record("objects", "confirmed", detail);
        uploaded.objects++;
        uploaded.bytes += object.bytes;
      } catch (error) {
        // A request that started and did not get a definite answer may have written: the outcome is unknown.
        const uncertain = started && !(error instanceof GithubError && error.definitive);
        failures.push({ error, object: detail, uncertain });
        try {
          // Each failed object keeps its own outcome, so no refusal is hidden behind another failure.
          journal.record("objects", uncertain ? "uncertain" : "failed", {
            ...detail,
            errorCode: objectFailureCode(error),
            ...(error instanceof GithubError ? { status: error.status } : {}),
            ...(error instanceof ContractError && typeof error.details?.actualSha === "string"
              ? { actualSha: error.details.actualSha }
              : {}),
          });
        } catch (journalError) {
          // no-cause: The upload's own error is rethrown below; a journal that cannot record its outcome
          // leaves the intent row without one (uncertain by construction, never a success), and the
          // attempt's final row is tried again by the caller.
          void journalError;
        }
        throw error;
      }
    };
    for (const object of objects) {
      const run = Promise.all(needs.get(object.sha)!.map((sha) => confirmed.get(sha)!)).then(() =>
        limit(() => upload(object)),
      );
      // Observed at once: a dependency that failed never leaves a rejection without a handler.
      // no-cause: The upload's own failure is in `failures` and rethrown after every upload settles.
      run.catch((error: unknown) => error);
      confirmed.set(object.sha, run);
    }
    // Every upload settles before the result is read, so the journal holds each object's final state.
    await Promise.allSettled(confirmed.values());
    if (failures.length) {
      // The failure a person must act on leads (an authority or audit refusal, a secret, a GitHub
      // refusal); the attempt as a whole is uncertain when any write had no definite answer.
      const primary = [...failures].sort((a, b) => failureRank(a) - failureRank(b))[0]!;
      currentObject = primary.object;
      partial.uncertain = failures.some((failure) => failure.uncertain);
      objectOutcomes = { failed: failures.length, uncertain: failures.filter((failure) => failure.uncertain).length };
      throw primary.error;
    }
    currentObject = undefined;
    await verifyCommit();
    partial.phase = "ref";
    const current = await git.snapshot(plan.repo);
    if (current.sha !== plan.localSha || current.head !== plan.head)
      throw prError("LOCAL_HEAD_CHANGED", "Local branch or HEAD changed during upload.");
    const remoteSha = await readRef(request, plan.repo, plan.head);
    if (remoteSha !== plan.localSha) {
      if (remoteSha !== plan.remoteSha)
        throw prError("REMOTE_REF_CHANGED", "Remote branch changed during publication; no ref update was attempted.");
      try {
        if (remoteSha)
          await auditedRequest(`repos/${plan.repo}/git/refs/heads/${encodeURIComponent(plan.head)}`, "PATCH", {
            sha: plan.localSha,
            force: false,
          });
        else
          await auditedRequest(`repos/${plan.repo}/git/refs`, "POST", {
            ref: `refs/heads/${plan.head}`,
            sha: plan.localSha,
          });
      } catch (error) {
        // An authority failure on the ref write must not be followed by a read made with the ended context,
        // nor by a "ref confirmed" journal row for a write the publisher was no longer allowed to make.
        if (
          error instanceof ContractError &&
          ["PUBLICATION_AUDIT_FAILED", "PERMISSION_DENIED", "RUNTIME_CONTEXT_INACTIVE"].includes(error.code)
        )
          throw error;
        if ((await readRef(request, plan.repo, plan.head)) !== plan.localSha) throw error;
        journal.record("ref", "confirmed", { sha: plan.localSha });
        partial.uncertain = false;
      }
    }
    if ((await readRef(request, plan.repo, plan.head)) !== plan.localSha)
      throw prError("REMOTE_REF_CHANGED", "Remote branch moved before PR publication.");
    partial.refPublished = true;
    const body = input.body
      ? `${input.body}\n\nPublication: Git Data API via ravi pr publish; head ${plan.localSha}. No git push or pre-push hook was run by this command. Validation is described above and in CI.\n`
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
              budgetMs,
              objectsUploaded: uploaded.objects,
              objectCount: plan.objectCount,
              bytesUploaded: uploaded.bytes,
              uploadBytes: plan.uploadBytes,
            })
          : error
        : error instanceof GithubError
          ? githubRefusal(error, partial.phase, currentObject)
          : unexpectedPublicationFailure(error, partial.phase, plan);
    // GitHub answered this request with a refusal: nothing was written, so the outcome is known. When
    // uploads failed together, their own outcomes already decided it.
    if (!objectOutcomes && error instanceof GithubError && error.definitive) partial.uncertain = false;
    const others = objectOutcomes && objectOutcomes.failed > 1 ? objectOutcomes : undefined;
    const message = others
      ? `${failure.message} ${others.failed - 1} other object upload(s) also failed` +
        (others.uncertain
          ? `, ${others.uncertain} of all ${others.failed} without a definite answer (GitHub may hold them); `
          : "; ") +
        "each one is in the publication journal. A rerun with the same --expect-sha skips what GitHub already holds."
      : failure.message;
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
    throw prError(failure.code, message, { ...failure.details, partial }, failure.exitCode);
  } finally {
    journal.close();
  }
}

/** The error code an object's own journal row carries. */
function objectFailureCode(error: unknown): string {
  if (error instanceof GithubError) return error.secretDetected ? "GITHUB_SECRET_DETECTED" : "GITHUB_REQUEST_FAILED";
  if (error instanceof ContractError) return error.code;
  return "PUBLICATION_FAILED";
}

/** Which failed upload leads the error: the one a person must act on first. */
function failureRank(failure: { error: unknown; uncertain: boolean }): number {
  const { error } = failure;
  if (error instanceof ContractError) return error.code === "PUBLICATION_TIMEOUT" ? 4 : 0;
  if (error instanceof GithubError) {
    if (error.secretDetected) return 1;
    if (error.definitive) return 2;
  }
  return failure.uncertain ? 3 : 4;
}

/** Objects this one names: a tree's entries, a commit's tree and parents. */
function objectDependencies(object: GitObject): string[] {
  if (object.type === "tree")
    return ((object.payload.tree as { type: string; sha: string }[]) ?? [])
      .filter((entry) => entry.type !== "commit")
      .map((entry) => entry.sha);
  if (object.type === "commit") return [object.payload.tree as string, ...((object.payload.parents as string[]) ?? [])];
  return [];
}

const publicationLog = logger.child("pr-publish");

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
