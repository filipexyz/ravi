import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { z } from "zod";
import { ContractError } from "../cli/agent-contract.js";

export const SHA = /^[a-f0-9]{40}$/;
export const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const LIMITS = { commits: 100 };
export const PUBLICATION_CONTEXT_REQUIRED_MESSAGE =
  "pr publish requires an authenticated session context; run through the gateway/agent.";
const sha = z.string().regex(SHA);
const repo = z.string().max(200).regex(REPO);
const branch = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\s\x00-\x1f~^:?*[\\]+$/);
export const phaseSchema = z.enum(["preflight", "objects", "ref", "pr", "follow", "ready", "verify", "complete"]);
export type PublicationPhase = z.infer<typeof phaseSchema>;
export const planSchema = z.object({
  repo,
  base: branch,
  head: branch,
  localSha: sha,
  treeSha: sha,
  remoteSha: sha.nullable(),
  commitCount: z.number().int().nonnegative(),
  objectCount: z.number().int().nonnegative(),
  uploadBytes: z.number().int().nonnegative(),
  refAction: z.enum(["create", "advance", "reuse"]),
  prAction: z.enum(["create", "reuse", "ready"]),
  prNumber: z.number().int().positive().nullable(),
  replySession: z.string().min(1).max(255),
  followAction: z.literal("reconcile"),
});
export type PublicationPlan = z.infer<typeof planSchema>;
export const resultSchema = z.object({
  publicationId: z.string(),
  attemptId: z.string(),
  repo,
  base: branch,
  head: branch,
  localSha: sha,
  remoteSha: sha,
  treeSha: sha,
  pr: z.object({
    number: z.number().int().positive(),
    url: z.string().url(),
    reused: z.boolean(),
    ready: z.literal(true),
    /**
     * Whether the PR description names the published head: `stale` when a reused PR still says an earlier one
     * (publish never edits an existing PR), `unmarked` when it carries no publication line. Absent: not read.
     */
    bodyHead: z.enum(["current", "stale", "unmarked"]).optional(),
  }),
  follow: z.object({
    watchId: z.string(),
    ciWatchId: z.string(),
    triggerId: z.string(),
    replySession: z.string(),
    verifiedAt: z.string(),
  }),
  checks: z.object({ state: z.enum(["pending", "success", "failure"]), count: z.number().int().nonnegative() }),
});
export const partialSchema = z.object({
  publicationId: z
    .string()
    .regex(/^prpub_[a-f0-9]{24}$/)
    .optional(),
  attemptId: z.string().uuid().optional(),
  phase: phaseSchema,
  repo,
  head: branch,
  localSha: sha,
  refPublished: z.boolean(),
  prNumber: z.number().int().positive().nullable(),
  uncertain: z.boolean(),
  localPollingPaused: z.literal(true).optional(),
  /** A person put a ready PR back to draft while the publication ran: it was not promoted again. */
  draftRefused: z.literal(true).optional(),
});
/** Where a publication was when its budget ran out. Uploaded counts are objects GitHub confirmed in this attempt. */
export const timeoutSchema = z.object({
  phase: phaseSchema,
  budgetMs: z.number().int().positive(),
  objectsUploaded: z.number().int().nonnegative(),
  objectCount: z.number().int().nonnegative().nullable(),
  bytesUploaded: z.number().int().nonnegative(),
  uploadBytes: z.number().int().nonnegative().nullable(),
});
export type PublicationTimeout = z.infer<typeof timeoutSchema>;

export function prError(
  code: string,
  message: string,
  details: Record<string, unknown> = {},
  exitCode = 1,
): ContractError {
  return new ContractError("pr publish", code, message, exitCode, {
    ...errorDiagnostic(message, { operation: "pr publish" }),
    ...{
      retryable: false,
      suggestedAction: "Correct the reported condition and rerun ravi pr publish with the same expected SHA.",
      ...details,
    },
  });
}

/**
 * One text for the terminal and the gateway. It names no git command: which commits to redo, and how, depends on
 * where they sit in the branch, so the refusal says what is wrong and the step ends with the new --expect-sha.
 */
export const COMMIT_IDENTITY_RECOVERY_ACTION =
  "Redo the listed commits with your own identity, then publish the new HEAD with ravi pr publish --expect-sha <new HEAD>.";

const COMMIT_IDENTITY_LISTED = 3;

/** The refusal text: which commits, which role, who is expected. Never echoes the received e-mail. */
export function commitIdentityRefusalMessage(
  refused: ReadonlyArray<{ sha: string; roles: ReadonlySet<"author" | "committer"> }>,
): string {
  const roles = new Set<string>();
  for (const entry of refused) for (const role of entry.roles) roles.add(role);
  const roleText = roles.size > 1 ? "author and committer" : (roles.values().next().value ?? "author or committer");
  const listed = refused
    .slice(0, COMMIT_IDENTITY_LISTED)
    .map((entry) => entry.sha.slice(0, 12))
    .join(", ");
  const more = refused.length > COMMIT_IDENTITY_LISTED ? ` and ${refused.length - COMMIT_IDENTITY_LISTED} more` : "";
  return `Commit${refused.length > 1 ? "s" : ""} ${listed}${more} ${refused.length > 1 ? "have" : "has"} a ${roleText} e-mail without a real domain (a placeholder such as r@x); the verified operator's identity is expected, so pr publish did not start.`;
}

/** Next step per failed-publication code; a code without one gets the generic step. */
const PUBLICATION_RECOVERY_ACTIONS: ReadonlyMap<string, string> = new Map([
  [
    "GIT_OBJECT_MISMATCH",
    "Compare the local and remote commit and tree; never accept a replacement SHA or move the ref by hand.",
  ],
  [
    "NON_FAST_FORWARD",
    "Integrate the remote work explicitly or choose another work branch; publication never forces a ref.",
  ],
  [
    "REMOTE_REF_CHANGED",
    "Integrate the remote work explicitly or choose another work branch; publication never forces a ref.",
  ],
  [
    "FOLLOW_RUNTIME_UNAVAILABLE",
    "Update/start the normal Ravi runtime, then rerun publication with the same expected SHA.",
  ],
  [
    "PUBLICATION_TIMEOUT",
    "Rerun the same command with the same --expect-sha: a push that already moved the branch is reused. A larger budget is " +
      "RAVI_PR_PUBLISH_TIMEOUT_MS in the environment of the process that publishes, which for a session turn is the " +
      "daemon; a variable in the caller's own shell does not cross the gateway.",
  ],
  [
    "PR_PUBLICATION_INCOMPLETE",
    "Inspect partial publication state and rerun the same publication with --expect-sha to reconcile.",
  ],
  [
    "PUBLICATION_REQUEST_TIMEOUT",
    "Inspect partial publication state and rerun the same publication with --expect-sha to reconcile.",
  ],
  [
    "PUBLICATION_AUDIT_FAILED",
    "Inspect partial publication state and rerun the same publication with --expect-sha to reconcile.",
  ],
  [
    "CONTEXT_EXPIRED",
    "The turn's runtime context expired before the command ran, so this is not a missing grant: rerun the same command with the same --expect-sha from a new turn and keep that turn open until it exits.",
  ],
  [
    "GITHUB_SECRET_DETECTED",
    "Remove the secret from the commit. For a test fixture, build the token-shaped string at runtime (for example by concatenation) so it no longer matches a real token pattern, commit, and rerun ravi pr publish.",
  ],
  [
    "LOCAL_HEAD_CHANGED",
    "Check which commit you mean to publish, then rerun with --expect-sha set to that local HEAD.",
  ],
  ["PUBLICATION_LIMIT", "Split the branch into smaller publications under the commit limit in ravi pr publish --help."],
  ["GIT_FORMAT_UNSUPPORTED", "Publish from a SHA-1 repository; SHA-256 repositories are unsupported."],
  ["COMMIT_IDENTITY_INVALID", COMMIT_IDENTITY_RECOVERY_ACTION],
  [
    "LOCAL_GIT_CONFIG_REFUSED",
    "Remove the url.*, http.*, include, credential.*, protocol.* or askpass keys from the repository's own Git config (.git/config or the worktree config), then rerun with the same --expect-sha.",
  ],
  [
    "GIT_PUSH_FAILED",
    "Read the git output in the result: if the pre-push hook failed, fix and commit; if GitHub refused the push, fix what it reports. Then rerun ravi pr publish with the new --expect-sha.",
  ],
  [
    "PUBLICATION_BUSY",
    "Wait for the other publication of this branch to finish, then rerun with the same --expect-sha.",
  ],
  [
    "RUNTIME_CONTEXT_INACTIVE",
    "The context that started publication is no longer live, so this is not a missing grant: rerun the same command with the same --expect-sha from a live turn and keep it open until it exits; a push that already moved the branch is reused.",
  ],
  [
    "PUBLICATION_RESPONSE_TOO_LARGE",
    "Inspect the oversized git or GitHub response; a rerun alone hits the same output limit.",
  ],
  ["WORKTREE_DIRTY", "Commit the intended changes before publishing the branch."],
  ["PR_CONFLICT", "Resolve the existing PR explicitly or choose another branch; no automatic retarget or reopen."],
]);

/** Every code with its own next step; each also has its own headline (`publicationFailureHeadline`). */
export const PUBLICATION_RECOVERY_CODES: readonly string[] = [...PUBLICATION_RECOVERY_ACTIONS.keys()];

export const DRAFT_REFUSED_RECOVERY =
  "Ask the person who set the PR back to draft before running ravi pr publish again: a rerun finds a draft and promotes it.";

export const PAUSED_CI_RECOVERY =
  "See dist/bundle/watch-local-state.md in the installed package. After a successful poll, rerun the same publication with --expect-sha.";

export function publicationRecoveryAction(code: string, details: Record<string, unknown> = {}): string {
  if (code === "PR_PUBLICATION_INCOMPLETE" && partialSchema.safeParse(details.partial).data?.localPollingPaused)
    return PAUSED_CI_RECOVERY;
  if (code === "PR_PUBLICATION_INCOMPLETE" && partialSchema.safeParse(details.partial).data?.draftRefused)
    return DRAFT_REFUSED_RECOVERY;
  return (
    PUBLICATION_RECOVERY_ACTIONS.get(code) ??
    "Inspect ravi pr publish --help and correct the reported condition before retrying."
  );
}

const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;

/**
 * The headline a remote caller reads for a failed publication, built from the code and the typed fields
 * `projectPublicationDetails` allows. The daemon's own text never crosses (no payload passthrough), so a code
 * without an entry keeps the generic headline.
 */
export function publicationFailureHeadline(code: string, details: Record<string, unknown> = {}): string | undefined {
  switch (code) {
    case "PUBLICATION_TIMEOUT": {
      const timeout = timeoutSchema.safeParse(details.timeout);
      if (!timeout.success) return "pr publish ran out of its time budget before it finished.";
      const { budgetMs, phase, objectsUploaded, objectCount, bytesUploaded, uploadBytes } = timeout.data;
      const progress =
        objectCount === null || uploadBytes === null
          ? phase === "ref"
            ? "while git push ran (the branch may already be on GitHub)"
            : "before the upload size was measured"
          : `after GitHub confirmed ${objectsUploaded} of ${objectCount} objects (${mib(bytesUploaded)} of ${mib(uploadBytes)})`;
      return `pr publish ran out of its ${Math.round(budgetMs / 1000)}s budget in phase ${phase}, ${progress}.`;
    }
    case "PUBLICATION_REQUEST_TIMEOUT":
      return "One git or GitHub request of pr publish passed its own time limit while the publication still had budget left.";
    case "PR_PUBLICATION_INCOMPLETE": {
      const partial = partialSchema.safeParse(details.partial);
      if (!partial.success) return "pr publish stopped before it finished; part of it may already be on GitHub.";
      const { phase, refPublished, prNumber, localPollingPaused, draftRefused } = partial.data;
      if (draftRefused)
        return `A person put the PR back to draft while pr publish ran (phase ${phase}${prNumber ? `, PR #${prNumber}` : ""}); it was not promoted again.`;
      if (localPollingPaused)
        return `Local CI polling is paused. pr publish stopped in phase ${phase}${prNumber ? ` (PR #${prNumber})` : ""}.`;
      return `pr publish stopped in phase ${phase}${refPublished ? ", after the branch reached GitHub" : ""}${prNumber ? ` (PR #${prNumber})` : ""}.`;
    }
    case "RUNTIME_CONTEXT_INACTIVE":
      return "The turn that started pr publish is no longer live, so the publication stopped; part of it may already be on GitHub.";
    case "CONTEXT_EXPIRED":
      return "The turn's runtime context expired, so pr publish did not run.";
    case "GIT_PUSH_FAILED":
      return "git push did not move the branch: the pre-push hook failed or GitHub refused the push.";
    case "GITHUB_SECRET_DETECTED":
      return "GitHub push protection refused the upload: a secret was detected.";
    case "NON_FAST_FORWARD":
      return "The remote branch has commits the local head does not contain; pr publish never forces a ref.";
    case "REMOTE_REF_CHANGED": {
      // Said from what the publication recorded, never "nothing was written" after a confirmed push.
      const partial = partialSchema.safeParse(details.partial);
      if (partial.success && partial.data.prNumber)
        return `The remote branch moved to another commit after PR #${partial.data.prNumber} was published; check the remote state before retrying.`;
      if (partial.success && partial.data.refPublished)
        return "The remote branch moved to another commit after it was on GitHub at this publication's commit; check the remote state before retrying.";
      if (partial.success && !partial.data.uncertain)
        return "The remote branch is at another commit; this publication did not move it and never forces a ref.";
      return "The remote branch changed during publication; check the remote state before retrying.";
    }
    case "LOCAL_HEAD_CHANGED":
      return "The local branch or HEAD is not the expected commit (--expect-sha).";
    case "WORKTREE_DIRTY":
      return "The worktree has uncommitted changes, so pr publish did not start.";
    case "PUBLICATION_LIMIT":
      return "The branch exceeds the publication limit of missing commits.";
    case "LOCAL_GIT_CONFIG_REFUSED":
      return "The repository's own Git config changes where or how a push goes, so pr publish did not push.";
    case "GIT_FORMAT_UNSUPPORTED":
      return "The branch uses a git format pr publish does not support.";
    case "COMMIT_IDENTITY_INVALID": {
      const role =
        details.identityRole === "author" || details.identityRole === "committer" ? details.identityRole : null;
      const sha =
        typeof details.actualSha === "string" && SHA.test(details.actualSha) ? details.actualSha.slice(0, 12) : null;
      return `${sha ? `Commit ${sha}` : "A commit to publish"} has ${role ? `a ${role}` : "an author and/or committer"} e-mail without a real domain (for example r@x), so pr publish did not start.`;
    }
    case "PR_CONFLICT":
      return "An existing PR for this branch does not fit this publication; there is no automatic retarget or reopen.";
    case "PUBLICATION_BUSY":
      return "Another publication is active for this repository and branch.";
    case "FOLLOW_RUNTIME_UNAVAILABLE":
      return "The PR's CI follow could not be set up because the Ravi runtime is not available.";
    case "GIT_OBJECT_MISMATCH": {
      const partial = partialSchema.safeParse(details.partial);
      // A PR already written (the final verification runs after it) is named, never denied.
      if (partial.success && partial.data.prNumber)
        return `GitHub reports the branch with another commit or tree than the local one, after PR #${partial.data.prNumber} was published; check the remote state before retrying.`;
      return partial.success && partial.data.refPublished
        ? "GitHub reports the branch with another commit or tree than the local one, before any PR write; check the remote state before retrying."
        : "The commit GitHub reports does not match the local one, so pr publish stopped before any PR write.";
    }
    case "PUBLICATION_AUDIT_FAILED":
      return "pr publish could not write its publication record in the Ravi database; check the remote state before retrying.";
    case "PUBLICATION_RESPONSE_TOO_LARGE":
      return "A git or GitHub response of pr publish exceeded the output limit; a rerun hits the same limit.";
    default:
      return undefined;
  }
}

/** This is the complete allowlist for remote plans/partial failures, never a payload passthrough. */
export function projectPublicationDetails(value: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const plan = planSchema.safeParse(value.plan);
  if (plan.success) result.plan = plan.data;
  const partial = partialSchema.safeParse(value.partial);
  if (partial.success) result.partial = partial.data;
  const timeout = timeoutSchema.safeParse(value.timeout);
  if (timeout.success) result.timeout = timeout.data;
  for (const key of ["expectedSha", "actualSha"])
    if (typeof value[key] === "string" && SHA.test(value[key] as string)) result[key] = value[key];
  if (value.identityRole === "author" || value.identityRole === "committer") result.identityRole = value.identityRole;
  if (["blob", "tree", "commit"].includes(String(value.objectType))) result.objectType = value.objectType;
  return result;
}
