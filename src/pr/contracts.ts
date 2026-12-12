import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { z } from "zod";
import { ContractError } from "../cli/agent-contract.js";

export const SHA = /^[a-f0-9]{40}$/;
export const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** The GitHub login every published commit is authored as; unset means the operator whose token publishes. */
export const PR_COMMIT_IDENTITY_SETTING = "pr.publish.commit_identity";
/** A GitHub user login, or the bot user of a GitHub App (`<slug>[bot]`). */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
/** Whether published commits must credit Ravi and new PR bodies end with the Ravi footer: "on" (unset) or "off". */
export const PR_ATTRIBUTION_SETTING = "pr.publish.attribution";
/**
 * Ravi's public co-author identity, the bot user of the project's GitHub App, so GitHub shows Ravi on every commit
 * `ravi pr publish` uploads, as Claude Code does with its own trailer: the public bot user `ravi-in-git[bot]` (user
 * id 286731866) of the project's GitHub App `ravi-in-git`. Its noreply address uses the bot USER id, not the App id. It
 * is public, not a credential (no App key or installation id lives here). Null would turn the trailer requirement off.
 * A fork names its own with RAVI_PR_COAUTHOR in the publishing process.
 */
export const RAVI_COAUTHOR: string | null = "ravi-in-git[bot] <286731866+ravi-in-git[bot]@users.noreply.github.com>";
/** The last line Ravi adds to the body of a PR it creates, linking the project. */
export const RAVI_PR_FOOTER = "🤖 Generated with [Ravi](https://github.com/filipexyz/ravi)";
export const COAUTHOR_IDENTITY = /^[^<>\x00-\x1f\x7f]+ <[^\s<>@\x00-\x1f\x7f]+@[^\s<>@\x00-\x1f\x7f]+>$/;
/**
 * The co-author trailer value a published commit must carry. `invalid` when RAVI_PR_COAUTHOR is set but malformed: the
 * publication then refuses instead of silently requiring nothing.
 */
export function raviCoauthor(env: NodeJS.ProcessEnv = process.env): { value: string | null; invalid: boolean } {
  const configured = env.RAVI_PR_COAUTHOR?.trim();
  if (configured)
    return COAUTHOR_IDENTITY.test(configured) ? { value: configured, invalid: false } : { value: null, invalid: true };
  return { value: RAVI_COAUTHOR, invalid: false };
}
export const LIMITS = { commits: 100, objects: 5000, bytes: 50 * 1024 * 1024, blobBytes: 8 * 1024 * 1024 };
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
/** Which unpublished commit lacks the Ravi co-author trailer, and the trailer value to add. */
export const attributionCheckSchema = z.object({
  commit: sha,
  coauthor: z.string().max(400).regex(COAUTHOR_IDENTITY),
});
/** Which unpublished commit carries an identity other than the publishing account, and the identity to use. */
export const authorCheckSchema = z.object({
  commit: sha,
  field: z.enum(["author", "committer", "both"]),
  login: z.string().regex(GITHUB_LOGIN),
  name: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\x00-\x1f\x7f<>]+$/),
  expectedEmail: z
    .string()
    .max(320)
    .regex(/^[^\s<>@\x00-\x1f\x7f]+@[^\s<>@\x00-\x1f\x7f]+$/),
});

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

/** Next step per failed-publication code; a code without one gets the generic step. */
const PUBLICATION_RECOVERY_ACTIONS: ReadonlyMap<string, string> = new Map([
  ["GIT_OBJECT_MISMATCH", "Compare local and remote object hashes; never accept a replacement SHA or move the ref."],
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
    "Rerun the same command with the same --expect-sha: objects GitHub already holds are skipped. A larger budget is " +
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
  ["PUBLICATION_LIMIT", "Split the branch into smaller publications under the limits in ravi pr publish --help."],
  [
    "GIT_FORMAT_UNSUPPORTED",
    "Publish a branch without the unsupported git feature (signed or nonstandard commits, new submodules, LFS, SHA-256).",
  ],
  [
    "PUBLICATION_BUSY",
    "Wait for the other publication of this branch to finish, then rerun with the same --expect-sha.",
  ],
  [
    "RUNTIME_CONTEXT_INACTIVE",
    "The context that started publication is no longer live, so this is not a missing grant: rerun the same command with the same --expect-sha from a live turn and keep it open until it exits; uploaded objects are skipped.",
  ],
  [
    "PUBLICATION_RESPONSE_TOO_LARGE",
    "Inspect the oversized git or GitHub response; a rerun alone hits the same output limit.",
  ],
  ["WORKTREE_DIRTY", "Commit the intended changes before publishing the branch."],
  ["PR_CONFLICT", "Resolve the existing PR explicitly or choose another branch; no automatic retarget or reopen."],
  [
    "PR_AUTHOR_MISMATCH",
    "Na sua própria worktree, refaça só os commits que ainda não estão no GitHub com a identidade no escopo do comando: git -c user.name=<details.authorCheck.name> -c user.email=<details.authorCheck.expectedEmail> commit --amend --no-edit --reset-author (vários commits: o mesmo -c num git rebase --rebase-merges --exec com esse comando, a partir do último commit já publicado). Depois rode ravi pr publish de novo com o NOVO HEAD em --expect-sha. Não use git config: a configuração do repositório vale para todas as worktrees. Nunca force-push.",
  ],
  [
    "PR_ATTRIBUTION_MISSING",
    "Na sua própria worktree, acrescente Co-Authored-By: <details.attributionCheck.coauthor> ao bloco final de trailers de cada commit que ainda não está no GitHub (git commit --amend, ou git rebase -i --rebase-merges a partir do último commit já publicado) e rode ravi pr publish de novo com o NOVO HEAD em --expect-sha. Nunca force-push. O dono da instalação pode desligar com pr.publish.attribution=off.",
  ],
  [
    "PR_AUTHOR_UNRESOLVED",
    "Confira o login do GitHub no host do Ravi (gh auth status) e, se definido, o login em pr.publish.commit_identity (setting do dono); depois rode ravi pr publish de novo com o mesmo --expect-sha.",
  ],
  [
    "PR_ATTRIBUTION_UNRESOLVED",
    "Corrija ou remova RAVI_PR_COAUTHOR no processo que publica (o daemon) e rode ravi pr publish de novo com o mesmo --expect-sha.",
  ],
]);

/** Every code with its own next step; each also has its own headline (`publicationFailureHeadline`). */
export const PUBLICATION_RECOVERY_CODES: readonly string[] = [...PUBLICATION_RECOVERY_ACTIONS.keys()];

export function publicationRecoveryAction(code: string): string {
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
          ? "before the upload size was measured"
          : `after GitHub confirmed ${objectsUploaded} of ${objectCount} objects (${mib(bytesUploaded)} of ${mib(uploadBytes)})`;
      return `pr publish ran out of its ${Math.round(budgetMs / 1000)}s budget in phase ${phase}, ${progress}.`;
    }
    case "PUBLICATION_REQUEST_TIMEOUT":
      return "One git or GitHub request of pr publish passed its own time limit while the publication still had budget left.";
    case "PR_PUBLICATION_INCOMPLETE": {
      const partial = partialSchema.safeParse(details.partial);
      if (!partial.success) return "pr publish stopped before it finished; part of it may already be on GitHub.";
      const { phase, refPublished, prNumber } = partial.data;
      return `pr publish stopped in phase ${phase}${refPublished ? ", after the branch reached GitHub" : ""}${prNumber ? ` (PR #${prNumber})` : ""}.`;
    }
    case "RUNTIME_CONTEXT_INACTIVE":
      return "The turn that started pr publish is no longer live, so the publication stopped; part of it may already be on GitHub.";
    case "CONTEXT_EXPIRED":
      return "The turn's runtime context expired, so pr publish did not run.";
    case "GITHUB_SECRET_DETECTED":
      return "GitHub push protection refused the upload: a secret was detected.";
    case "NON_FAST_FORWARD":
      return "The remote branch has commits the local head does not contain; pr publish never forces a ref.";
    case "REMOTE_REF_CHANGED":
      return "The remote branch changed during publication; no ref update was attempted.";
    case "LOCAL_HEAD_CHANGED":
      return "The local branch or HEAD is not the expected commit (--expect-sha).";
    case "WORKTREE_DIRTY":
      return "The worktree has uncommitted changes, so pr publish did not start.";
    case "PUBLICATION_LIMIT":
      return "The branch exceeds a publication limit (commits, objects or bytes).";
    case "GIT_FORMAT_UNSUPPORTED":
      return "The branch uses a git format pr publish does not support.";
    case "PR_CONFLICT":
      return "An existing PR for this branch does not fit this publication; there is no automatic retarget or reopen.";
    case "PUBLICATION_BUSY":
      return "Another publication is active for this repository and branch.";
    case "FOLLOW_RUNTIME_UNAVAILABLE":
      return "The PR's CI follow could not be set up because the Ravi runtime is not available.";
    case "GIT_OBJECT_MISMATCH":
      return "A local git object does not match its identity, so pr publish stopped before moving the ref.";
    case "PUBLICATION_AUDIT_FAILED":
      return "pr publish could not write its publication record in the Ravi database; check the remote state before retrying.";
    case "PR_AUTHOR_MISMATCH": {
      const check = authorCheckSchema.safeParse(details.authorCheck);
      if (!check.success) return "Um commit não está com a identidade que publica; nada foi enviado.";
      const who = { author: "O autor", committer: "O committer", both: "O autor e o committer" }[check.data.field];
      return `${who} do commit ${check.data.commit.slice(0, 7)} não é a identidade que publica (${check.data.login}); nada foi enviado.`;
    }
    case "PR_ATTRIBUTION_MISSING": {
      const check = attributionCheckSchema.safeParse(details.attributionCheck);
      return check.success
        ? `O commit ${check.data.commit.slice(0, 7)} não traz o Ravi como coautor no bloco final de trailers; nada foi enviado.`
        : "Um commit não traz o Ravi como coautor no bloco final de trailers; nada foi enviado.";
    }
    case "PR_AUTHOR_UNRESOLVED":
      return "pr publish não conseguiu ler no GitHub a identidade que publica; nada foi enviado.";
    case "PR_ATTRIBUTION_UNRESOLVED":
      return "RAVI_PR_COAUTHOR está malformado, então pr publish não sabe qual coautor exigir; nada foi enviado.";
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
  const authorCheck = authorCheckSchema.safeParse(value.authorCheck);
  if (authorCheck.success) result.authorCheck = authorCheck.data;
  const attributionCheck = attributionCheckSchema.safeParse(value.attributionCheck);
  if (attributionCheck.success) result.attributionCheck = attributionCheck.data;
  for (const key of ["expectedSha", "actualSha"])
    if (typeof value[key] === "string" && SHA.test(value[key] as string)) result[key] = value[key];
  if (["blob", "tree", "commit"].includes(String(value.objectType))) result.objectType = value.objectType;
  return result;
}
