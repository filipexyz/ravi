import { dbGetSetting } from "../router/router-db.js";
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { z } from "zod";
import { ContractError } from "../cli/agent-contract.js";
import { CliExpectedError } from "../cli/expected-error.js";
import { isAutomationHoldCause } from "../permissions/source/hold.js";
import { logger } from "../utils/logger.js";
import { publishGhPr, type GhPrPublicationDeps } from "../hooks/gh-pr-publish.js";
import type { GhWatchFollowContext } from "../hooks/gh-watch.js";
import { publicationBudgetMs, publicationTimeoutError } from "./budget.js";
import {
  planSchema,
  PR_ATTRIBUTION_SETTING,
  PR_COMMIT_IDENTITY_SETTING,
  prError,
  publicationRecoveryAction,
  RAVI_PR_FOOTER,
  raviCoauthor,
  REPO,
  SHA,
  type PublicationPhase,
} from "./contracts.js";
import { LocalGit, planObjects } from "./git.js";
import {
  commitSchema,
  findPublicationPr,
  GithubError,
  oidSchema,
  parseGithub,
  readGithubIdentity,
  readPublishingAccount,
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
}
export async function preparePublication(
  input: PublicationInput,
  request: GithubRequest,
  git = new LocalGit(input.cwd),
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
  const objects = await planObjects(git, request, repo, snapshot.sha);
  await requirePublishingIdentity(request, objects);
  requireRaviAttribution(objects);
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

/** Whether this installation credits Ravi on published commits and new PR bodies (`pr.publish.attribution`, default on). */
export function raviAttributionOn(): boolean {
  return dbGetSetting(PR_ATTRIBUTION_SETTING)?.trim().toLowerCase() !== "off";
}

type CommitObject = { type: string; sha: string; payload: Record<string, unknown> };

/**
 * The trailer block of a commit message: its last paragraph, when every line in it is a `Key: value` trailer (or a
 * folded continuation). A `Co-Authored-By` line anywhere else (the body, a code block, a line with text before it) is
 * text, not a trailer, and does not credit anyone.
 */
export function commitTrailers(message: string): { key: string; value: string }[] {
  const paragraphs = message
    .replace(/\r\n/g, "\n")
    .trimEnd()
    .split(/\n[ \t]*\n/);
  if (paragraphs.length < 2) return [];
  const lines = paragraphs[paragraphs.length - 1]!.split("\n");
  const trailers: { key: string; value: string }[] = [];
  for (const line of lines) {
    const field = /^([A-Za-z0-9][A-Za-z0-9-]*):[ \t]+(\S.*)$/.exec(line);
    if (field) trailers.push({ key: field[1]!.toLowerCase(), value: field[2]!.trim() });
    else if (/^[ \t]+\S/.test(line) && trailers.length) trailers[trailers.length - 1]!.value += ` ${line.trim()}`;
    else return [];
  }
  return trailers;
}

/** `Name <email>` with the exact name and the email compared without case. */
function sameIdentity(value: string, wanted: string): boolean {
  const split = (text: string) => /^(.*\S) <([^<>]+)>$/.exec(text.trim());
  const a = split(value);
  const b = split(wanted);
  return Boolean(a && b && a[1] === b[1] && a[2]!.toLowerCase() === b[2]!.toLowerCase());
}

/**
 * With attribution on, every commit this publication uploads must carry `Co-Authored-By: <Ravi co-author>` in its
 * trailer block, so GitHub shows Ravi on it. Commits are uploaded byte for byte, so the trailer belongs in the local
 * commit; a commit without it is refused before any upload. Commits GitHub holds are not checked. The model's own
 * trailer is not required (a person's commit has none) and does not count as Ravi's.
 */
function requireRaviAttribution(objects: CommitObject[]) {
  if (!raviAttributionOn()) return;
  const coauthor = raviCoauthor();
  if (coauthor.invalid)
    throw prError(
      "PR_ATTRIBUTION_UNRESOLVED",
      "RAVI_PR_COAUTHOR não está no formato 'Nome <email>', então pr publish não sabe qual coautor exigir; nada foi enviado.",
      {
        suggestedAction: publicationRecoveryAction("PR_ATTRIBUTION_UNRESOLVED"),
      },
    );
  if (!coauthor.value) return;
  for (const object of objects) {
    if (object.type !== "commit") continue;
    const credited = commitTrailers(String(object.payload.message ?? "")).some(
      (trailer) => trailer.key === "co-authored-by" && sameIdentity(trailer.value, coauthor.value!),
    );
    if (credited) continue;
    throw prError(
      "PR_ATTRIBUTION_MISSING",
      `O commit ${object.sha.slice(0, 7)} não traz o Ravi como coautor no bloco final de trailers; nada foi enviado.`,
      {
        attributionCheck: { commit: object.sha, coauthor: coauthor.value },
        suggestedAction: publicationRecoveryAction("PR_ATTRIBUTION_MISSING"),
      },
    );
  }
}

/**
 * Every commit this publication uploads must carry a GitHub identity, so the history credits a real account and not a
 * placeholder (`r <r@x>`) an agent configured. Without `pr.publish.commit_identity`, author and committer are the
 * account whose token publishes (the operator). With it, the author is that configured account and the committer is it
 * or the operator. Commits GitHub already holds are never checked or rewritten, and with no commit to upload no
 * identity is read at all. An unreadable identity uploads nothing.
 */
async function requirePublishingIdentity(request: GithubRequest, objects: CommitObject[]) {
  const commits = objects.filter((object) => object.type === "commit");
  if (!commits.length) return;
  const configured = dbGetSetting(PR_COMMIT_IDENTITY_SETTING)?.trim() || null;
  let operator: Awaited<ReturnType<typeof readPublishingAccount>>;
  let author: Awaited<ReturnType<typeof readPublishingAccount>>;
  try {
    operator = await readPublishingAccount(request);
    author = configured ? await readGithubIdentity(request, configured) : operator;
  } catch (error) {
    if (error instanceof ContractError && error.code === "PR_AUTHOR_UNRESOLVED") throw error;
    throw prError(
      "PR_AUTHOR_UNRESOLVED",
      configured
        ? `Não foi possível ler no GitHub a identidade configurada em ${PR_COMMIT_IDENTITY_SETTING}; nada foi enviado.`
        : "Não foi possível ler a conta do GitHub que publica; nada foi enviado.",
      errorDiagnostic(error, { operation: "pr publish" }),
    );
  }
  const committers = new Set([...author.emails, ...(configured ? operator.emails : [])]);
  const emailOf = (person: unknown) => String((person as { email?: unknown } | undefined)?.email ?? "").toLowerCase();
  for (const object of commits) {
    const authorOk = author.emails.has(emailOf(object.payload.author));
    const committerOk = committers.has(emailOf(object.payload.committer));
    if (authorOk && committerOk) continue;
    const field = !authorOk && !committerOk ? "both" : !authorOk ? "author" : "committer";
    throw prError(
      "PR_AUTHOR_MISMATCH",
      `O ${field === "both" ? "autor e o committer" : field === "author" ? "autor" : "committer"} do commit ${object.sha.slice(0, 7)} não é a identidade que publica (${author.login}); nada foi enviado.`,
      {
        authorCheck: {
          commit: object.sha,
          field,
          login: author.login,
          name: author.name,
          expectedEmail: author.expectedEmail,
        },
        suggestedAction: publicationRecoveryAction("PR_AUTHOR_MISMATCH"),
      },
    );
  }
}

/**
 * The body of a PR the publication creates. Attribution on: the author's text without any copy of the Ravi footer line,
 * the publication note, and the footer once as the last line. Attribution off: the author's text as written and a
 * neutral note that does not name Ravi; Ravi adds nothing of its own.
 */
export function publicationBody(text: string, sha: string, attribution: boolean): string {
  if (!attribution)
    return `${text}\n\nPublished through the GitHub Git Data API; head ${sha}. No git push or pre-push hook was run. Validation is described above and in CI.\n`;
  const own = text
    .split("\n")
    .filter((line) => line.trim() !== RAVI_PR_FOOTER)
    .join("\n")
    .trimEnd();
  return `${own}\n\nPublication: Git Data API via ravi pr publish; head ${sha}. No git push or pre-push hook was run by this command. Validation is described above and in CI.\n\n${RAVI_PR_FOOTER}\n`;
}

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
    publication?: Omit<GhPrPublicationDeps, "request" | "phase" | "onPr" | "beforeFollow" | "afterFollow">;
  },
) {
  const { input, plan, git, objects } = prepared;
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
  const uploaded = { objects: 0, bytes: 0 };
  let currentObject: { objectType: string; sha: string; path?: string } | undefined;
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
    for (const object of objects) {
      currentObject = { objectType: object.type, sha: object.sha, ...(object.path ? { path: object.path } : {}) };
      const plural = object.type === "tree" ? "trees" : `${object.type}s`;
      const created = parseGithub(
        oidSchema,
        await auditedRequest(`repos/${plan.repo}/git/${plural}`, "POST", object.payload),
      );
      if (created.sha !== object.sha)
        throw prError(
          "GIT_OBJECT_MISMATCH",
          "GitHub created an object with a different SHA. The branch has not been moved.",
          { objectType: object.type, expectedSha: object.sha, actualSha: created.sha },
        );
      uploaded.objects++;
      uploaded.bytes += object.bytes;
      currentObject = undefined;
    }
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
    const body = input.body ? publicationBody(input.body, plan.localSha, raviAttributionOn()) : undefined;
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
      pr: { number: published.number, url: published.url, reused: published.reused, ready: true as const },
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
              objectsUploaded: uploaded.objects,
              objectCount: plan.objectCount,
              bytesUploaded: uploaded.bytes,
              uploadBytes: plan.uploadBytes,
            })
          : error
        : error instanceof GithubError
          ? githubRefusal(error, partial.phase, currentObject)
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
    throw prError(failure.code, failure.message, { ...failure.details, partial }, failure.exitCode);
  } finally {
    journal.close();
  }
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
