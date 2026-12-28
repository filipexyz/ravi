import { createHash, createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { CliApiError, cliApiError } from "@/server/cli/errors";
import { assertOwnerPolicy, readOwnerPolicy, repositorySchema } from "./policy";
import type { MemberRole } from "@/server/console/authorization";

const target = { project: z.string().min(1).max(200), repository: repositorySchema };
const proposalSchema = z.object({
  action: z.literal("propose"), ...target, operationId: z.uuid(), expectedBaseSha: z.string().regex(/^[a-f0-9]{40}$/),
  title: z.string().min(1).max(200).refine((v) => !/[\r\n\0]/.test(v)), body: z.string().max(10_000),
  files: z.array(z.object({ path: z.string().min(1).max(250), content: z.string().max(65_536) }).strict()).min(1).max(30),
}).strict();
const requestSchema = z.discriminatedUnion("action", [z.object({ action: z.literal("status"), ...target }).strict(), proposalSchema]);
type Proposal = z.infer<typeof proposalSchema>;
export type OwnerContext = {
  requestId: string; user: { id: string }; organization: { id: string }; membership: { role: MemberRole };
  localInstallation: { id: string; status: string }; scopes: readonly string[];
};
type Connection = { status: string; externalAccountId: string | null; metadataJson: Record<string, unknown> };
export type OwnerDeps = {
  /** Re-read CLI session/installation/actor records before each provider mutation. */
  reauthenticate: (initial: OwnerContext) => Promise<OwnerContext>;
  env?: NodeJS.ProcessEnv; fetch?: typeof fetch; now?: () => Date; policy?: () => Promise<unknown>;
  project?: (ctx: OwnerContext, ref: string) => Promise<{ id: string; organizationId: string; status: string } | null>;
  connections?: (organizationId: string) => Promise<Connection[]>;
  audit?: (ctx: OwnerContext, event: Record<string, unknown>) => Promise<void>;
};

type Json = Record<string, unknown>;
const object = (v: unknown): Json => v && typeof v === "object" && !Array.isArray(v) ? v as Json : {};
const text = (v: unknown): string => typeof v === "string" ? v : "";
const unavailable = () => cliApiError(502, "PROVIDER_CONNECTION_UNAVAILABLE", "GitHub owner operation failed; retry with the same operation ID.");
const conflict = () => cliApiError(409, "CONFLICT", "The base or operation branch changed. Inspect it before starting a new operation.");

async function defaultAudit(ctx: OwnerContext, event: Json) {
  const { db, schema } = await import("@/server/db");
  await db.insert(schema.auditEvents).values({ organizationId: ctx.organization.id, actorType: "user", actorId: ctx.user.id,
    action: `github_owner.${String(event.outcome)}`, targetType: "local_installation", targetId: ctx.localInstallation.id,
    requestId: ctx.requestId, metadataJson: event });
}

export async function handleGithubOwner(ctx: OwnerContext, raw: unknown, deps: OwnerDeps) {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) throw cliApiError(400, "PAYLOAD_INVALID", "Use a valid GitHub owner status or propose request.");
  const input = parsed.data;
  const audit = (event: Json) => (deps.audit ?? defaultAudit)(ctx, { action: input.action, repository: input.repository,
    installationId: ctx.localInstallation.id, ...(input.action === "propose" ? { operationId: input.operationId } : {}), ...event });
  try {
    const env = deps.env ?? process.env;
    const { project, githubInstallation } = await authorizeOwner(ctx, input, deps, env);
    if (input.action === "propose") validateFiles(input.files);
    await audit({ outcome: "authorized", projectId: project.id });
    const rawProvider = githubHttp(deps.fetch ?? fetch);
    const provider: Http = async (method, ...args) => {
      if (method !== "GET") {
        const fresh = await deps.reauthenticate(ctx);
        if (fresh.user.id !== ctx.user.id || fresh.organization.id !== ctx.organization.id || fresh.localInstallation.id !== ctx.localInstallation.id) {
          throw cliApiError(403, "INSTALLATION_MISMATCH", "The GitHub owner caller changed during the operation.");
        }
        const current = await authorizeOwner(fresh, input, deps, env);
        if (current.project.id !== project.id || current.githubInstallation !== githubInstallation) throw conflict();
      }
      return rawProvider(method, ...args);
    };
    const jwt = await ownerAppJwt(env, (deps.now ?? (() => new Date()))());
    const app = object(await provider("GET", "/app", jwt));
    const slug = text(app.slug);
    if (!/^[a-zA-Z0-9-]+$/.test(slug) || String(app.id) !== env.RAVI_GITHUB_APP_ID?.trim()) throw unavailable();
    const providerInstallation = object(await provider("GET", `/app/installations/${githubInstallation}`, jwt));
    if (String(providerInstallation.app_id) !== String(app.id) || String(providerInstallation.id) !== githubInstallation || providerInstallation.suspended_at) throw unavailable();
    const tokenReply = object(await provider("POST", `/app/installations/${githubInstallation}/access_tokens`, jwt, {
      repositories: [input.repository.split("/")[1]], permissions: input.action === "propose" ? { contents: "write", pull_requests: "write" } : { contents: "read", pull_requests: "read" },
    }));
    const token = text(tokenReply.token);
    if (!token) throw unavailable();
    let result: Json;
    try {
      const botRecord = object(await provider("GET", `/users/${encodeURIComponent(`${slug}[bot]`)}`, token));
      if (botRecord.type !== "Bot" || botRecord.login !== `${slug}[bot]` || typeof botRecord.id !== "number") throw unavailable();
      const bot = { id: botRecord.id, login: text(botRecord.login) };
      const repository = input.repository.toLowerCase();
      const repo = object(await provider("GET", `/repos/${repository}`, token));
      const defaultBranch = text(repo.default_branch);
      if (!defaultBranch || repo.full_name?.toString().toLowerCase() !== repository) throw unavailable();
      const baseRef = object(await provider("GET", `/repos/${repository}/git/ref/heads/${encodeURIComponent(defaultBranch)}`, token));
      const baseSha = text(object(baseRef.object).sha);
      if (!/^[a-f0-9]{40}$/.test(baseSha)) throw unavailable();
      const common = { repository, projectId: project.id, installationId: ctx.localInstallation.id, bot };
      result = input.action === "status" ? { ...common, defaultBranch, baseSha, operations: ["status", "propose"] }
        : { ...common, ...await propose(provider, token, input, { ...common, defaultBranch, baseSha }) };
      await audit({ outcome: "completed", projectId: project.id, ...(input.action === "propose" ? { commitSha: result.commitSha, pullRequest: result.pullRequest } : {}) });
    } finally {
      // Cleanup must remain possible after the caller or its grant is revoked.
      try { await rawProvider("DELETE", "/installation/token", token); }
      catch { await audit({ outcome: "token_revoke_failed", projectId: project.id }); throw unavailable(); }
    }
    return result;
  } catch (error) {
    await audit({ outcome: "failed", code: error instanceof CliApiError ? error.code : "SERVER_UNAVAILABLE" });
    if (error instanceof CliApiError) throw error;
    throw unavailable();
  }
}

async function authorizeOwner(ctx: OwnerContext, input: { project: string; repository: string }, deps: OwnerDeps, env: NodeJS.ProcessEnv) {
  if (ctx.localInstallation.status !== "active") throw cliApiError(403, "INSTALLATION_REVOKED");
  if (!/^[a-zA-Z0-9-]{1,100}$/.test(ctx.localInstallation.id)) throw cliApiError(403, "INSTALLATION_MISMATCH");
  if (!ctx.scopes.includes("console.projects.link")) throw cliApiError(403, "PROJECT_ACCESS_DENIED");
  const project = await (deps.project ?? (async (c, ref) => {
    const { findAccessibleProjectRecord } = await import("@/server/console/project-access");
    return findAccessibleProjectRecord(c, ref, "write");
  }))(ctx, input.project);
  if (!project || project.organizationId !== ctx.organization.id || project.status !== "active") throw cliApiError(403, "PROJECT_ACCESS_DENIED");
  assertOwnerPolicy(await (deps.policy ?? (() => readOwnerPolicy(env)))(), { organizationId: ctx.organization.id, projectId: project.id, repository: input.repository, installationId: ctx.localInstallation.id });
  const connections = await (deps.connections ?? (async (id) => (await import("@/server/console/github-app")).listOrganizationGithubConnections(id)))(ctx.organization.id);
  const connection = connections.find((c) => c.status === "active" && connectionRepositories(c.metadataJson).includes(input.repository.toLowerCase()));
  const githubInstallation = text(connection?.metadataJson.installationId) || String(connection?.metadataJson.installationId ?? connection?.externalAccountId ?? "");
  if (!connection || !/^\d+$/.test(githubInstallation)) throw cliApiError(403, "PROVIDER_CONNECTION_UNAVAILABLE", "No active linked GitHub App covers this repository.");
  return { project, githubInstallation };
}

function connectionRepositories(metadata: Json) {
  // linked_user connections are restricted to their selected subset, never its installation-wide list.
  const source = metadata.repositoryAccess === "linked_user" ? metadata.selectedRepositories : metadata.repositories ?? metadata.selectedRepositories;
  return Array.isArray(source) ? source.flatMap((v) => {
    const name = typeof v === "string" ? v : text(object(v).fullName);
    return name ? [name.toLowerCase()] : [];
  }) : [];
}

function validateFiles(files: Proposal["files"]) {
  const paths = new Set<string>();
  let total = 0;
  for (const file of files) {
    const parts = file.path.split("/");
    if (/[\x00-\x1f\x7f\\]/.test(file.path) || parts.some((p) => !p || p === "." || p === ".." || [".git", ".github"].includes(p.toLowerCase())) || paths.has(file.path) || file.content.includes("\0")) {
      throw cliApiError(400, "PAYLOAD_INVALID", "Files must be unique normalized text paths outside .git and .github.");
    }
    paths.add(file.path);
    const size = Buffer.byteLength(file.content, "utf8");
    total += size;
    if (size > 65_536 || total > 262_144) throw cliApiError(413, "PAYLOAD_INVALID", "Proposal text exceeds the file or total size limit.");
  }
  for (const path of paths) if ([...paths].some((other) => other.startsWith(`${path}/`))) throw cliApiError(400, "PAYLOAD_INVALID", "File paths cannot overlap directories.");
}

type Http = ReturnType<typeof githubHttp>;
function githubHttp(fetchImpl: typeof fetch) {
  return async (method: string, path: string, token: string, body?: unknown, missing = false): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetchImpl(`https://api.github.com${path}`, { method, redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "ravi-console-owner", "x-github-api-version": "2022-11-28" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch { throw unavailable(); }
    if (missing && response.status === 404) return null;
    if (!response.ok) throw unavailable();
    if (response.status === 204) return null;
    try { return await response.json(); } catch { throw unavailable(); }
  };
}

async function ownerAppJwt(env: NodeJS.ProcessEnv, now: Date) {
  try {
    const appId = env.RAVI_GITHUB_APP_ID?.trim();
    const raw = env.RAVI_GITHUB_APP_PRIVATE_KEY_FILE ? await readFile(env.RAVI_GITHUB_APP_PRIVATE_KEY_FILE, "utf8") : env.RAVI_GITHUB_APP_PRIVATE_KEY;
    if (!appId || !raw) throw new Error("missing");
    const key = raw.includes("BEGIN") ? raw.replace(/\\n/g, "\n") : Buffer.from(raw, "base64").toString("utf8");
    const iat = Math.floor(now.getTime() / 1000) - 60;
    const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const input = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: appId, iat, exp: iat + 540 })}`;
    return `${input}.${createSign("RSA-SHA256").update(input).sign(key).toString("base64url")}`;
  } catch { throw cliApiError(503, "PROVIDER_CONNECTION_UNAVAILABLE", "Configure the central GitHub App ID and private key file."); }
}

async function propose(http: Http, token: string, input: Proposal, context: { repository: string; projectId: string; installationId: string; bot: { id: number; login: string }; defaultBranch: string; baseSha: string }) {
  const { repository, installationId, bot, defaultBranch } = context;
  const prefix = `/repos/${repository}`;
  const branch = `owner/${installationId}/${input.operationId}`;
  if (branch === defaultBranch) throw conflict();
  const sorted = [...input.files].sort((a, b) => a.path.localeCompare(b.path, "en"));
  const digest = createHash("sha256").update(JSON.stringify({ ...input, project: context.projectId, repository, files: sorted })).digest("hex");
  const marker = `Ravi-Owner-Operation: ${input.operationId}\nRavi-Owner-Digest: ${digest}`;
  const message = `${input.title}\n\n${marker}`;
  const refPath = `${prefix}/git/ref/heads/${encodeURIComponent(branch)}`;
  const head = `${repository.split("/")[0]}:${branch}`;
  const findPr = async () => {
    const values = await http("GET", `${prefix}/pulls?state=all&head=${encodeURIComponent(head)}&per_page=100`, token);
    if (!Array.isArray(values) || values.length > 1) throw conflict();
    return values[0] ? object(values[0]) : null;
  };
  let ref = await http("GET", refPath, token, undefined, true);
  const reused = ref !== null;
  if (!ref && (context.baseSha !== input.expectedBaseSha || await findPr())) throw conflict();
  if (ref) {
    const sha = text(object(object(ref).object).sha);
    if (!/^[a-f0-9]{40}$/.test(sha)) throw conflict();
    await verifyCommit(http, token, prefix, sha, input.expectedBaseSha, message, bot.login);
  }
  // Re-derive the content-addressed tree even on retry: a message digest alone
  // cannot prove that an existing branch contains the requested files.
  const newTreeSha = await proposalTree(http, token, prefix, input.expectedBaseSha, sorted);
  if (!ref) {
    // GitHub derives author/committer from the installation credential. No invented bot email.
    const commit = object(await http("POST", `${prefix}/git/commits`, token, { message, tree: newTreeSha, parents: [input.expectedBaseSha] }));
    const commitSha = text(commit.sha);
    if (!/^[a-f0-9]{40}$/.test(commitSha)) throw unavailable();
    await verifyCommit(http, token, prefix, commitSha, input.expectedBaseSha, message, bot.login, newTreeSha);
    // Recheck the default branch before the only ref mutation; never update or force a ref.
    const latest = object(await http("GET", `${prefix}/git/ref/heads/${encodeURIComponent(defaultBranch)}`, token));
    if (text(object(latest.object).sha) !== input.expectedBaseSha) throw conflict();
    try { ref = await http("POST", `${prefix}/git/refs`, token, { ref: `refs/heads/${branch}`, sha: commitSha }); }
    catch (error) { if (!reconcilable(error)) throw error; ref = await http("GET", refPath, token, undefined, true); if (!ref) throw error; }
  }
  const commitSha = text(object(object(ref).object).sha);
  if (!/^[a-f0-9]{40}$/.test(commitSha)) throw conflict();
  const commit = await verifyCommit(http, token, prefix, commitSha, input.expectedBaseSha, message, bot.login, newTreeSha);
  let pr = await findPr();
  if (!pr) {
    try { pr = object(await http("POST", `${prefix}/pulls`, token, { title: input.title, body: `${input.body}\n\n<!-- ${marker} -->`, head: branch, base: defaultBranch, draft: false })); }
    catch (error) { if (!reconcilable(error)) throw error; pr = await findPr(); if (!pr) throw error; }
  }
  if (object(pr.user).login !== bot.login || pr.draft !== false || object(pr.head).sha !== commitSha || object(pr.head).ref !== branch || object(pr.base).ref !== defaultBranch || !text(pr.body).includes(marker)) throw conflict();
  const url = text(pr.html_url);
  if (!url.startsWith(`https://github.com/${repository}/pull/`) || typeof pr.number !== "number") throw unavailable();
  const author = object(object(commit.commit).author);
  return { operationId: input.operationId, branch, commitSha, pullRequest: { number: pr.number, url, state: pr.state, draft: false },
    gitAuthor: { name: text(author.name), email: text(author.email) }, reused };
}

function reconcilable(error: unknown) {
  // A denied revalidation never becomes a successful replay through provider reads.
  return error instanceof CliApiError && error.status === 502 && error.code === "PROVIDER_CONNECTION_UNAVAILABLE";
}

async function proposalTree(http: Http, token: string, prefix: string, baseSha: string, files: Proposal["files"]) {
  const base = object(await http("GET", `${prefix}/git/commits/${baseSha}`, token));
  const treeSha = text(object(base.tree).sha);
  if (!/^[a-f0-9]{40}$/.test(treeSha)) throw unavailable();
  const tree = object(await http("GET", `${prefix}/git/trees/${treeSha}?recursive=1`, token));
  if (tree.truncated !== false || !Array.isArray(tree.tree)) throw cliApiError(422, "PROVIDER_RESOURCE_UNAVAILABLE", "Repository tree cannot be safely inspected for this proposal.");
  const entries = new Map(tree.tree.map((v) => { const entry = object(v); return [text(entry.path), entry] as const; }));
  const changes = files.map((file) => {
    const parts = file.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const ancestor = entries.get(parts.slice(0, i).join("/"));
      if (ancestor && ancestor.type !== "tree") throw cliApiError(400, "PAYLOAD_INVALID", "A proposal path traverses a non-directory.");
    }
    const old = entries.get(file.path);
    if (old && (old.type !== "blob" || !["100644", "100755"].includes(text(old.mode)))) throw cliApiError(400, "PAYLOAD_INVALID", "A proposal cannot replace a directory or symbolic link.");
    return { path: file.path, mode: old?.mode ?? "100644", type: "blob", content: file.content };
  });
  const createdTree = object(await http("POST", `${prefix}/git/trees`, token, { base_tree: treeSha, tree: changes }));
  const newTreeSha = text(createdTree.sha);
  if (!/^[a-f0-9]{40}$/.test(newTreeSha) || newTreeSha === treeSha) throw cliApiError(400, "PAYLOAD_INVALID", "The proposal must change repository content.");
  return newTreeSha;
}

async function verifyCommit(http: Http, token: string, prefix: string, sha: string, parent: string, message: string, bot: string, treeSha?: string) {
  const commit = object(await http("GET", `${prefix}/commits/${sha}`, token));
  const parents = commit.parents;
  if (object(commit.author).login !== bot || object(commit.author).type !== "Bot" || object(commit.commit).message !== message || !Array.isArray(parents) || parents.length !== 1 || object(parents[0]).sha !== parent) throw conflict();
  if (treeSha && object(object(commit.commit).tree).sha !== treeSha) throw conflict();
  const author = object(object(commit.commit).author);
  if (!text(author.name) || !text(author.email)) throw unavailable();
  return commit;
}
