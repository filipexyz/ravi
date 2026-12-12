import { z } from "zod";
import { publicationRequestTimeoutMs } from "./budget.js";
import { GITHUB_LOGIN, LIMITS, prError, REPO, SHA } from "./contracts.js";
import { runProcess } from "./process.js";

export type GithubRequest = (
  endpoint: string,
  method: string,
  body?: Record<string, unknown>,
) => Promise<unknown> | unknown;
/** What GitHub said when it refused a request: its message and, for push protection, the token types it matched. */
export interface GithubErrorBody {
  message: string | null;
  secretTokenTypes: string[];
}
const GITHUB_MESSAGE_LIMIT = 240;
const NO_BODY: GithubErrorBody = { message: null, secretTokenTypes: [] };
/**
 * Read GitHub's error body. Only the message and the matched token types leave this function: the
 * bypass placeholders GitHub returns with a secret-scanning refusal are never kept, logged or shown.
 */
export function parseGithubErrorBody(text: string): GithubErrorBody {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // no-cause: A body that is not JSON carries no GitHub message to keep; the HTTP status still travels.
    return NO_BODY;
  }
  if (!value || typeof value !== "object") return NO_BODY;
  const record = value as Record<string, unknown>;
  const raw = typeof record.message === "string" ? record.message.replace(/\s+/g, " ").trim() : "";
  const message = raw ? (raw.length > GITHUB_MESSAGE_LIMIT ? `${raw.slice(0, GITHUB_MESSAGE_LIMIT - 1)}…` : raw) : null;
  const metadata = record.metadata as Record<string, unknown> | undefined;
  const scanning = metadata?.secret_scanning as Record<string, unknown> | undefined;
  const placeholders = Array.isArray(scanning?.bypass_placeholders) ? scanning.bypass_placeholders : [];
  const secretTokenTypes = [
    ...new Set(
      placeholders
        .map((entry) => (entry as Record<string, unknown> | null)?.token_type)
        .filter((type): type is string => typeof type === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(type)),
    ),
  ];
  return { message, secretTokenTypes };
}
export class GithubError extends Error {
  constructor(
    readonly status: number,
    readonly body: GithubErrorBody = NO_BODY,
  ) {
    super(body.message ? `GitHub request failed (${status}): ${body.message}` : `GitHub request failed (${status}).`);
  }
  /** GitHub push protection: the content holds something that matches a real secret pattern. */
  get secretDetected(): boolean {
    return this.body.secretTokenTypes.length > 0 || /secret detected/i.test(this.body.message ?? "");
  }
  /** A refusal of this exact request; repeating it gets the same answer and nothing was written. */
  get definitive(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}
/**
 * Bytes one request moves, so its deadline grows with them. An upload carries its own body. Reading a
 * blob to learn whether GitHub already holds it returns the content, whose size is not known here, so
 * it is allowed the largest blob a publication accepts (base64).
 */
export function carriedBytes(endpoint: string, method: string, input?: string): number {
  if (input) return Buffer.byteLength(input);
  return method === "GET" && /\/git\/blobs\/[a-f0-9]{40}$/.test(endpoint) ? Math.ceil((LIMITS.blobBytes * 4) / 3) : 0;
}
export function githubClient(signal?: AbortSignal): GithubRequest {
  return async (endpoint, method, body) => {
    const args = ["api", "--hostname", "github.com", "--include", "--method", method, endpoint];
    if (body) args.push("--input", "-");
    const input = body ? JSON.stringify(body) : undefined;
    const result = await runProcess("gh", args, {
      signal,
      input,
      timeoutMs: publicationRequestTimeoutMs(carriedBytes(endpoint, method, input)),
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    });
    const raw = result.stdout.toString("utf8");
    const header = /^HTTP\/[\d.]+ (\d{3})[^\r\n]*\r?\n[\s\S]*?\r?\n\r?\n/.exec(raw);
    if (!header)
      throw prError(
        "GITHUB_UNAVAILABLE",
        "GitHub returned no usable response. Check gh authentication and connectivity.",
        { retryable: true },
      );
    const status = Number(header[1]);
    if (status < 200 || status >= 300 || result.code !== 0)
      throw new GithubError(status, parseGithubErrorBody(raw.slice(header[0].length)));
    try {
      return JSON.parse(raw.slice(header[0].length));
    } catch {
      throw prError("GITHUB_RESPONSE_INVALID", "GitHub returned an invalid JSON response.");
    }
  };
}

export const pullSchema = z.object({
  number: z.number().int().positive(),
  node_id: z.string().min(1),
  html_url: z.string(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean(),
  head: z.object({ ref: z.string(), sha: z.string().regex(SHA), repo: z.object({ full_name: z.string() }) }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
});
export type PullRequest = z.infer<typeof pullSchema>;
export function parseGithub<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw prError("GITHUB_RESPONSE_INVALID", "GitHub returned incomplete or inconsistent publication evidence.");
  return parsed.data;
}
export const oidSchema = z.object({ sha: z.string().regex(SHA) });
export const commitSchema = oidSchema.extend({ tree: oidSchema });
export const refSchema = z.object({
  ref: z.string(),
  object: z.object({ type: z.literal("commit"), sha: z.string().regex(SHA) }),
});
export const refPath = (repo: string, head: string) => `repos/${repo}/git/ref/heads/${encodeURIComponent(head)}`;
export async function optionalRequest(request: GithubRequest, endpoint: string): Promise<unknown | null> {
  try {
    return await request(endpoint, "GET");
  } catch (error) {
    if (error instanceof GithubError && error.status === 404) return null;
    throw error;
  }
}
export async function readRef(request: GithubRequest, repo: string, head: string): Promise<string | null> {
  const value = await optionalRequest(request, refPath(repo, head));
  if (value === null) return null;
  const ref = parseGithub(refSchema, value);
  if (ref.ref !== `refs/heads/${head}`)
    throw prError("REMOTE_REF_CHANGED", "GitHub returned a different branch reference.");
  return ref.object.sha;
}

/** Read all PRs for this head, not just the requested base; never silently retarget/reopen. */
export async function findPublicationPr(
  request: GithubRequest,
  repo: string,
  head: string,
  base: string,
): Promise<PullRequest | null> {
  if (!REPO.test(repo)) throw prError("USAGE_ERROR", "Expected --repo owner/repo.", {}, 2);
  const found: PullRequest[] = [];
  for (let page = 1; page <= 10; page++) {
    const query = new URLSearchParams({
      state: "all",
      head: `${repo.split("/")[0]}:${head}`,
      per_page: "100",
      page: String(page),
    });
    const batch = parseGithub(z.array(pullSchema).max(100), await request(`repos/${repo}/pulls?${query}`, "GET"));
    found.push(...batch);
    if (batch.length < 100) break;
    if (page === 10) throw prError("PR_CONFLICT", "PR lookup exceeded the supported history bound.");
  }
  if (
    found.some(
      (pr) =>
        pr.head.ref !== head ||
        pr.head.repo.full_name.toLowerCase() !== repo.toLowerCase() ||
        pr.base.repo.full_name.toLowerCase() !== repo.toLowerCase(),
    )
  )
    throw prError("PR_CONFLICT", "PR lookup returned a different repository or branch.");
  const open = found.filter((pr) => pr.state === "open");
  if (open.length === 1 && open[0]!.base.ref === base) return open[0]!;
  if (found.length)
    throw prError(
      "PR_CONFLICT",
      "This branch has a closed PR, another base, or multiple open PRs. Select a new branch or resolve the existing PR explicitly.",
    );
  return null;
}

/** A GitHub identity commits may carry, read from GitHub and never typed by an agent. */
export interface PublishingAccount {
  login: string;
  /** The addresses accepted for this account, lower-cased: its `<id>+<login>` noreply and, for the operator, its public profile email. */
  emails: ReadonlySet<string>;
  /** The address to commit with: the operator's public profile email, else the `<id>+<login>` noreply address. */
  expectedEmail: string;
  name: string;
}
const accountSchema = z.object({
  login: z.string().regex(GITHUB_LOGIN),
  id: z.number().int().positive(),
  type: z.string().optional(),
  name: z.string().nullish(),
  email: z.string().nullish(),
});
const EMAIL = /^[^\s<>@]+@[^\s<>@]+$/;
function accountFrom(value: unknown, withProfileEmail: boolean): PublishingAccount {
  const account = parseGithub(accountSchema, value);
  const noreply = `${account.id}+${account.login}@users.noreply.github.com`.toLowerCase();
  const profile = withProfileEmail && account.email && EMAIL.test(account.email) ? account.email.toLowerCase() : null;
  return {
    login: account.login,
    emails: new Set([noreply, ...(profile ? [profile] : [])]),
    expectedEmail: profile ?? noreply,
    name: account.name?.trim() || account.login,
  };
}
/** The account whose token publishes (the operator): its public profile email or its noreply address. */
export async function readPublishingAccount(request: GithubRequest): Promise<PublishingAccount> {
  return accountFrom(await request("user", "GET"), true);
}
/**
 * A configured identity, by login, from GitHub's public profile. Only its `<id>+<login>` noreply address is accepted
 * and suggested. A `<slug>[bot]` login must be a GitHub `Bot`; any other login must be a `User`.
 */
export async function readGithubIdentity(request: GithubRequest, login: string): Promise<PublishingAccount> {
  if (!GITHUB_LOGIN.test(login))
    throw prError("PR_AUTHOR_UNRESOLVED", "A identidade configurada para os commits não é um login do GitHub.");
  const raw = await request(`users/${encodeURIComponent(login)}`, "GET");
  const parsed = parseGithub(accountSchema, raw);
  const account = accountFrom(raw, false);
  if (account.login.toLowerCase() !== login.toLowerCase())
    throw prError("PR_AUTHOR_UNRESOLVED", "O GitHub resolveu a identidade configurada para outro login.");
  if (parsed.type !== (login.endsWith("[bot]") ? "Bot" : "User"))
    throw prError("PR_AUTHOR_UNRESOLVED", "O tipo da conta configurada no GitHub não confere com o login.");
  return account;
}
