import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliApiError } from "@/server/cli/errors";
import { assertOwnerPolicy, readOwnerPolicy } from "./policy";
import { handleGithubOwner, type OwnerContext, type OwnerDeps } from "./service";
import { testRole } from "@/server/console/authorization/test-helpers";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const BASE = "a".repeat(40), TREE = "b".repeat(40), NEW_TREE = "c".repeat(40);
const BOT = { id: 12345, login: "fixture-owner[bot]", type: "Bot" };
const ctx = (id = "installation-one"): OwnerContext => ({ requestId: "test-request", user: { id: "user-one" }, organization: { id: "org-one" }, membership: { role: testRole("developer") }, localInstallation: { id, status: "active" }, scopes: ["console.projects.link"] });
const status = { action: "status", project: "console", repository: "filipexyz/ravi-console" };
const proposal = () => ({ ...status, action: "propose", operationId: "5fb2e42e-839f-47c8-9542-a0e0167e416a", expectedBaseSha: BASE, title: "Document the owner health check", body: "Adds the tested verification step.", files: [{ path: "docs/health.md", content: "Run the health check.\n" }] });
type RecordValue = Record<string, unknown>;

function fixture() {
  const calls: { method: string; path: string; body?: RecordValue }[] = [];
  const branches = new Map<string, string>();
  const commits = new Map<string, RecordValue>();
  const prs: RecordValue[] = [];
  const audit: RecordValue[] = [];
  const policy = { version: 1, grants: [{ organizationId: "org-one", projectId: "project-one", repository: "filipexyz/ravi-console", allowedInstallationIds: "*" as string | string[], revokedInstallationIds: [] as string[] }] };
  const state = { base: BASE, refResponseLost: false, prResponseLost: false, falseAuthor: false, appMismatch: false, tokenRevokes: 0, revokeFails: false, reauthCalls: 0,
    treeEntries: [] as RecordValue[], repositoryAccess: "installation", selectedRepositories: [{ fullName: "filipexyz/ravi-console" }], connectionStatus: "active" };
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = decodeURIComponent(new URL(String(url)).pathname);
    const query = new URL(String(url)).searchParams;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as RecordValue : undefined;
    calls.push({ method, path, body });
    const json = (value: unknown, code = 200) => Response.json(value, { status: code });
    if (path === "/app") return json({ id: 42, slug: "fixture-owner" });
    if (path === "/app/installations/123") return json({ id: 123, app_id: state.appMismatch ? 43 : 42, suspended_at: null });
    if (path === "/app/installations/123/access_tokens") return json({ token: "test-installation-token" });
    if (path === "/installation/token") { state.tokenRevokes++; return state.revokeFails ? json({}, 503) : new Response(null, { status: 204 }); }
    if (path === "/users/fixture-owner[bot]") return json(BOT);
    const prefix = "/repos/filipexyz/ravi-console";
    if (path === prefix) return json({ full_name: "filipexyz/ravi-console", default_branch: "main" });
    if (path === `${prefix}/git/ref/heads/main`) return json({ object: { sha: state.base } });
    if (path.startsWith(`${prefix}/git/ref/heads/`)) {
      const branch = path.slice(`${prefix}/git/ref/heads/`.length);
      return branches.has(branch) ? json({ object: { sha: branches.get(branch) } }) : json({}, 404);
    }
    if (path === `${prefix}/git/commits/${BASE}`) return json({ sha: BASE, tree: { sha: TREE } });
    if (path === `${prefix}/git/trees/${TREE}`) return json({ tree: state.treeEntries, truncated: false });
    if (path === `${prefix}/git/trees` && method === "POST") return json({ sha: NEW_TREE });
    if (path === `${prefix}/git/commits` && method === "POST") {
      const sha = createHash("sha1").update(String(body?.message)).digest("hex");
      commits.set(sha, { sha, author: state.falseAuthor ? { login: "a-human", type: "User" } : BOT,
        commit: { message: body?.message, tree: { sha: body?.tree }, author: { name: "Fixture Owner", email: "actual-value-returned-by-provider@example.test" } }, parents: [{ sha: BASE }] });
      return json({ sha });
    }
    if (path.startsWith(`${prefix}/commits/`)) return json(commits.get(path.slice(`${prefix}/commits/`.length)) ?? {}, commits.has(path.slice(`${prefix}/commits/`.length)) ? 200 : 404);
    if (path === `${prefix}/git/refs` && method === "POST") {
      const branch = String(body?.ref).slice("refs/heads/".length);
      if (branches.has(branch)) return json({}, 422);
      branches.set(branch, String(body?.sha));
      if (state.refResponseLost) { state.refResponseLost = false; throw new Error("lost reply"); }
      return json({ object: { sha: body?.sha } }, 201);
    }
    if (path === `${prefix}/pulls` && method === "GET") return json(prs.filter((pr) => `filipexyz:${(pr.head as RecordValue).ref}` === query.get("head")));
    if (path === `${prefix}/pulls` && method === "POST") {
      if (prs.some((pr) => (pr.head as RecordValue).ref === body?.head)) return json({}, 422);
      const number = prs.length + 1;
      const pr = { number, html_url: `https://github.com/filipexyz/ravi-console/pull/${number}`, state: "open", draft: body?.draft, body: body?.body,
        user: BOT, head: { ref: body?.head, sha: branches.get(String(body?.head)) }, base: { ref: body?.base } };
      prs.push(pr);
      if (state.prResponseLost) { state.prResponseLost = false; throw new Error("lost reply"); }
      return json(pr, 201);
    }
    throw new Error(`Unexpected test GitHub request ${method} ${path}`);
  }) as typeof fetch;
  const deps: OwnerDeps = { env: { NODE_ENV: "test", RAVI_GITHUB_APP_ID: "42", RAVI_GITHUB_APP_PRIVATE_KEY: privateKey }, fetch: fetchImpl,
    reauthenticate: async (initial) => { state.reauthCalls++; return initial; },
    policy: async () => policy,
    project: async (c, ref) => c.membership.role.key === "developer" && ref === "console" ? { id: "project-one", organizationId: "org-one", status: "active" } : null,
    connections: async () => [{ status: state.connectionStatus, externalAccountId: "123", metadataJson: { installationId: 123, repositoryAccess: state.repositoryAccess,
      repositories: [{ fullName: "filipexyz/ravi-console" }], selectedRepositories: state.selectedRepositories } }],
    audit: async (_ctx, event) => { audit.push(event); } };
  return { deps, calls, branches, commits, prs, state, policy, audit };
}

async function code(run: Promise<unknown>) {
  try { await run; return "OK"; } catch (error) { if (error instanceof CliApiError) return error.code; throw error; }
}

describe("central GitHub owner broker", () => {
  test("two fresh installations share one connection without receiving provider tokens", async () => {
    const f = fixture();
    for (const installation of ["installation-one", "installation-two"]) {
      const result = await handleGithubOwner(ctx(installation), status, f.deps);
      expect(result).toMatchObject({ installationId: installation, projectId: "project-one", baseSha: BASE, defaultBranch: "main", bot: { id: BOT.id, login: BOT.login }, operations: ["status", "propose"] });
      expect(JSON.stringify(result)).not.toContain("test-installation-token");
    }
    expect(f.state.tokenRevokes).toBe(2);
    expect(f.calls.filter((c) => c.method !== "GET").every((c) => c.path.includes("access_tokens") || c.path === "/installation/token")).toBe(true);
    expect(f.calls.filter((c) => c.path.includes("access_tokens")).map((c) => c.body)).toEqual(Array(2).fill({ repositories: ["ravi-console"], permissions: { contents: "read", pull_requests: "read" } }));
  });

  test("current installation revocation and GitHub-only revocation deny before GitHub", async () => {
    const f = fixture();
    expect(await code(handleGithubOwner({ ...ctx(), localInstallation: { id: "installation-one", status: "revoked" } }, status, f.deps))).toBe("INSTALLATION_REVOKED");
    f.policy.grants[0]!.revokedInstallationIds.push("installation-one");
    expect(await code(handleGithubOwner(ctx(), status, f.deps))).toBe("REPO_NOT_SELECTED");
    expect(f.calls).toHaveLength(0);
    expect(await code(handleGithubOwner(ctx("installation-two"), status, f.deps))).toBe("OK");
  });

  test("wrong project, org, repository, member or CLI scope never reaches GitHub", async () => {
    const f = fixture();
    expect(await code(handleGithubOwner(ctx(), { ...status, project: "other" }, f.deps))).toBe("PROJECT_ACCESS_DENIED");
    expect(await code(handleGithubOwner({ ...ctx(), organization: { id: "org-two" } }, status, f.deps))).toBe("PROJECT_ACCESS_DENIED");
    expect(await code(handleGithubOwner(ctx(), { ...status, repository: "filipexyz/other" }, f.deps))).toBe("REPO_NOT_SELECTED");
    expect(await code(handleGithubOwner({ ...ctx(), membership: { role: testRole("viewer") } }, status, f.deps))).toBe("PROJECT_ACCESS_DENIED");
    expect(await code(handleGithubOwner({ ...ctx(), scopes: [] }, status, f.deps))).toBe("PROJECT_ACCESS_DENIED");
    expect(f.calls).toHaveLength(0);
  });

  test("uses linked-user selected subset and verifies the actual App installation", async () => {
    const f = fixture();
    f.state.repositoryAccess = "linked_user"; f.state.selectedRepositories = [];
    expect(await code(handleGithubOwner(ctx(), status, f.deps))).toBe("PROVIDER_CONNECTION_UNAVAILABLE");
    expect(f.calls).toHaveLength(0);
    f.state.repositoryAccess = "installation"; f.state.appMismatch = true;
    expect(await code(handleGithubOwner(ctx(), status, f.deps))).toBe("PROVIDER_CONNECTION_UNAVAILABLE");
    expect(f.calls.some((c) => c.path.includes("access_tokens"))).toBe(false);
  });

  test("creates one bot commit and ready PR, retries without changing refs or merging", async () => {
    const f = fixture();
    f.state.treeEntries = [{ path: "docs", type: "tree", mode: "040000" }, { path: "docs/health.md", type: "blob", mode: "100755" }];
    const first = await handleGithubOwner(ctx(), proposal(), f.deps);
    expect(f.state.reauthCalls).toBe(5); // token, tree, commit, ref, PR; cleanup bypasses authorization.
    expect(first).toMatchObject({ branch: `owner/installation-one/${proposal().operationId}`, reused: false,
      pullRequest: { number: 1, draft: false }, gitAuthor: { name: "Fixture Owner", email: "actual-value-returned-by-provider@example.test" } });
    f.state.base = "d".repeat(40); // A retry after another merge still returns the original PR.
    const second = await handleGithubOwner(ctx(), proposal(), f.deps);
    expect(second).toMatchObject({ commitSha: first.commitSha, pullRequest: first.pullRequest, reused: true });
    expect(f.prs).toHaveLength(1); expect(f.branches.size).toBe(1);
    expect(f.calls.filter((c) => c.path.endsWith("/git/commits") && c.method === "POST")).toHaveLength(1);
    expect(f.calls.find((c) => c.path.endsWith("/git/commits") && c.method === "POST")!.body).not.toHaveProperty("author");
    expect(f.calls.find((c) => c.path.endsWith("/git/trees") && c.method === "POST")!.body).toMatchObject({ tree: [{ mode: "100755" }] });
    expect(f.calls.filter((c) => c.path.endsWith("access_tokens"))[0]!.body).toMatchObject({ permissions: { contents: "write", pull_requests: "write" }, repositories: ["ravi-console"] });
    expect(f.calls.some((c) => c.method === "PATCH" || c.method === "PUT" || c.path.endsWith("/merge"))).toBe(false);
    expect(f.state.tokenRevokes).toBe(2);
    expect(JSON.stringify(f.audit)).not.toContain("Run the health check");
  });

  test("installation revoked after commit prevents ref creation and still cleans up the token", async () => {
    const f = fixture();
    f.deps.reauthenticate = async (initial) => f.commits.size ? { ...initial, localInstallation: { ...initial.localInstallation, status: "revoked" } } : initial;
    expect(await code(handleGithubOwner(ctx(), proposal(), f.deps))).toBe("INSTALLATION_REVOKED");
    expect(f.commits.size).toBe(1); expect(f.branches.size).toBe(0); expect(f.prs).toHaveLength(0);
    expect(f.calls.some((call) => call.method === "POST" && call.path.endsWith("/git/refs"))).toBe(false);
    expect(f.state.tokenRevokes).toBe(1);
  });

  test("fresh policy, project and connection revocation after ref prevents PR creation", async () => {
    for (const revoked of ["policy", "project", "connection"] as const) {
      const f = fixture();
      const project = f.deps.project!;
      f.deps.project = async (context, ref) => revoked === "project" && f.branches.size ? null : project(context, ref);
      f.deps.reauthenticate = async (initial) => {
        if (f.branches.size && revoked === "policy") f.policy.grants[0]!.revokedInstallationIds.push(initial.localInstallation.id);
        if (f.branches.size && revoked === "connection") f.state.connectionStatus = "revoked_by_user";
        return initial;
      };
      expect(await code(handleGithubOwner(ctx(), proposal(), f.deps))).toBe({ policy: "REPO_NOT_SELECTED", project: "PROJECT_ACCESS_DENIED", connection: "PROVIDER_CONNECTION_UNAVAILABLE" }[revoked]);
      expect(f.branches.size).toBe(1); expect(f.prs).toHaveLength(0);
      expect(f.calls.some((call) => call.method === "POST" && call.path.endsWith("/pulls"))).toBe(false);
      expect(f.state.tokenRevokes).toBe(1);
    }
  });

  test("fresh session rejection and actor changes deny token issuance", async () => {
    const f = fixture();
    f.deps.reauthenticate = async () => { throw new CliApiError(401, "AUTH_EXPIRED", "Expired test session"); };
    expect(await code(handleGithubOwner(ctx(), status, f.deps))).toBe("AUTH_EXPIRED");
    f.deps.reauthenticate = async (initial) => ({ ...initial, user: { id: "other-user" } });
    expect(await code(handleGithubOwner(ctx(), status, f.deps))).toBe("INSTALLATION_MISMATCH");
    expect(f.calls.some((call) => call.method === "POST")).toBe(false);
  });

  test("reconciles lost responses from ref and PR creation", async () => {
    const f = fixture(); f.state.refResponseLost = true; f.state.prResponseLost = true;
    const result = await handleGithubOwner(ctx(), proposal(), f.deps);
    expect(result).toMatchObject({ pullRequest: { number: 1, draft: false } });
    expect(f.prs).toHaveLength(1); expect(f.branches.size).toBe(1);
    await handleGithubOwner(ctx(), proposal(), f.deps);
    expect(f.prs).toHaveLength(1);
  });

  test("changed operation input and stale initial base fail closed", async () => {
    const f = fixture();
    await handleGithubOwner(ctx(), proposal(), f.deps);
    expect(await code(handleGithubOwner(ctx(), { ...proposal(), title: "Different work" }, f.deps))).toBe("CONFLICT");
    expect(f.prs).toHaveLength(1);
    const fresh = fixture(); fresh.state.base = "d".repeat(40);
    expect(await code(handleGithubOwner(ctx(), proposal(), fresh.deps))).toBe("CONFLICT");
    expect(fresh.branches.size).toBe(0); expect(fresh.state.tokenRevokes).toBe(1);
  });

  test("concurrent same-operation requests converge on one branch and PR", async () => {
    const f = fixture();
    const [one, two] = await Promise.all([handleGithubOwner(ctx(), proposal(), f.deps), handleGithubOwner(ctx(), proposal(), f.deps)]);
    expect(one.commitSha).toBe(two.commitSha); expect(one.pullRequest).toEqual(two.pullRequest);
    expect(f.branches.size).toBe(1); expect(f.prs).toHaveLength(1); expect(f.state.tokenRevokes).toBe(2);
  });

  test("failed token revocation is audited and never reported as success", async () => {
    const f = fixture(); f.state.revokeFails = true;
    expect(await code(handleGithubOwner(ctx(), status, f.deps))).toBe("PROVIDER_CONNECTION_UNAVAILABLE");
    expect(f.audit.some((event) => event.outcome === "token_revoke_failed")).toBe(true);
  });

  test("forged attribution prevents publication and still revokes provider token", async () => {
    const f = fixture(); f.state.falseAuthor = true;
    expect(await code(handleGithubOwner(ctx(), proposal(), f.deps))).toBe("CONFLICT");
    expect(f.branches.size).toBe(0); expect(f.prs).toHaveLength(0); expect(f.state.tokenRevokes).toBe(1);
  });

  test("a matching digest with different tree is refused; deleted operation branches are not recreated", async () => {
    const f = fixture();
    const first = await handleGithubOwner(ctx(), proposal(), f.deps);
    const commit = f.commits.get(String(first.commitSha))!.commit as RecordValue;
    commit.tree = { sha: "e".repeat(40) };
    expect(await code(handleGithubOwner(ctx(), proposal(), f.deps))).toBe("CONFLICT");
    expect(f.prs).toHaveLength(1);
    f.branches.clear();
    expect(await code(handleGithubOwner(ctx(), proposal(), f.deps))).toBe("CONFLICT");
    expect(f.branches.size).toBe(0);
  });

  test("rejects protected branch controls, merge actions, unsafe paths and oversized files", async () => {
    const f = fixture();
    for (const bad of [{ ...proposal(), branch: "main" }, { ...proposal(), action: "merge" }, { ...status, repository: "../other" },
      ...[".github/workflows/deploy.yml", ".git/config", "../secret", "foo/../secret", "/absolute", "foo\\bar"].map((path) => ({ ...proposal(), files: [{ path, content: "data" }] })),
      { ...proposal(), files: [{ path: "large.txt", content: "😀".repeat(20_000) }] }]) {
      expect(["PAYLOAD_INVALID"].includes(await code(handleGithubOwner(ctx(), bad, f.deps)))).toBe(true);
    }
    expect(f.calls).toHaveLength(0);
  });

  test("rejects symlink ancestor and replacement without publishing", async () => {
    for (const entries of [[{ path: "docs", type: "blob", mode: "120000" }], [{ path: "docs/health.md", type: "blob", mode: "120000" }]]) {
      const f = fixture(); f.state.treeEntries = entries;
      expect(await code(handleGithubOwner(ctx(), proposal(), f.deps))).toBe("PAYLOAD_INVALID");
      expect(f.branches.size).toBe(0); expect(f.state.tokenRevokes).toBe(1);
    }
  });

  test("private key FILE works and missing/empty/duplicate policy grants deny", async () => {
    const f = fixture();
    const directory = await mkdtemp(join(tmpdir(), "ravi-github-owner-"));
    try {
      const keyPath = join(directory, "app.pem"); await writeFile(keyPath, privateKey, { mode: 0o600 });
      f.deps.env = { NODE_ENV: "test", RAVI_GITHUB_APP_ID: "42", RAVI_GITHUB_APP_PRIVATE_KEY_FILE: keyPath };
      expect(await code(handleGithubOwner(ctx(), status, f.deps))).toBe("OK");
    } finally { await rm(directory, { recursive: true, force: true }); }
    expect(await code(readOwnerPolicy({ NODE_ENV: "test" }))).toBe("POLICY_DISABLED");
    const input = { organizationId: "org-one", projectId: "project-one", repository: status.repository, installationId: "installation-one" };
    f.policy.grants[0]!.allowedInstallationIds = [];
    expect(() => assertOwnerPolicy(f.policy, input)).toThrow();
    f.policy.grants[0]!.allowedInstallationIds = "*";
    f.policy.grants.push(f.policy.grants[0]!);
    expect(() => assertOwnerPolicy(f.policy, input)).toThrow();
  });
});
