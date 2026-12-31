import { accessSync, constants } from "node:fs";
import { isAbsolute, join } from "node:path";
import { COMMIT_IDENTITY_RECOVERY_ACTION, commitIdentityRefusalMessage, LIMITS, prError, SHA } from "./contracts.js";
import { PUBLICATION_TIMEOUT_CEILING_MS } from "./budget.js";
import { filterAgentRuntimeBaseEnv } from "../runtime/agent-env-policy.js";
import { runProcess } from "./process.js";

export interface GitSnapshot {
  head: string;
  sha: string;
  tree: string;
}
export function utf8(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw prError("GIT_FORMAT_UNSUPPORTED", "Git object contains text not representable as UTF-8.");
  }
}

export class LocalGit {
  readonly env: NodeJS.ProcessEnv;
  constructor(
    readonly cwd: string,
    readonly signal?: AbortSignal,
  ) {
    this.env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    Object.assign(this.env, { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" });
  }
  async run(args: string[], allowFailure = false) {
    const result = await runProcess(
      "git",
      ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", "-C", this.cwd, ...args],
      { env: this.env, signal: this.signal },
    );
    if (result.code && !allowFailure)
      throw prError(
        "LOCAL_GIT_INVALID",
        "Cannot read the requested worktree or Git object. Check branch, local history and origin.",
      );
    return result;
  }
  async text(args: string[]): Promise<string> {
    return (await this.run(args)).stdout.toString("utf8").trim();
  }
  async snapshot(repo: string): Promise<GitSnapshot> {
    if ((await this.text(["rev-parse", "--show-object-format"])) !== "sha1")
      throw prError("GIT_FORMAT_UNSUPPORTED", "Publication currently supports SHA-1 repositories only.");
    // The full ref, never the --short abbreviation: with a tag of the same name it reads heads/<name>.
    const full = await this.text(["symbolic-ref", "--quiet", "HEAD"]);
    if (!full.startsWith("refs/heads/")) throw prError("LOCAL_GIT_INVALID", "HEAD must be a local branch to publish.");
    const head = full.slice("refs/heads/".length);
    await this.run(["check-ref-format", `refs/heads/${head}`]);
    if ((await this.run(["status", "--porcelain=v1", "-z", "--untracked-files=normal"])).stdout.length)
      throw prError("WORKTREE_DIRTY", "Commit the worktree, including untracked files, before publishing.");
    const remote = await this.text(["remote", "get-url", "origin"]);
    const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)\/?$/.exec(
      remote,
    );
    if (!match || match[1]!.replace(/\.git$/, "").toLowerCase() !== repo.toLowerCase())
      throw prError("REPOSITORY_MISMATCH", "The origin remote must be the selected github.com repository.");
    return { head, sha: await this.text(["rev-parse", "HEAD"]), tree: await this.text(["rev-parse", "HEAD^{tree}"]) };
  }
  /**
   * True when Git will run a pre-push hook on this push: the hook path Git resolves (it follows
   * `core.hooksPath`) exists and is executable. Git ignores a hook file that is not executable.
   */
  async prePushHookInstalled(): Promise<boolean> {
    const path = await this.text(["rev-parse", "--git-path", "hooks/pre-push"]);
    try {
      accessSync(isAbsolute(path) ? path : join(this.cwd, path), constants.X_OK);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return false;
      if ((error as NodeJS.ErrnoException | undefined)?.code === "EACCES") return false;
      throw error;
    }
  }
  /**
   * Repository or worktree config can rewrite where a push goes or how it talks (`url.*.insteadOf` and
   * `pushInsteadOf`, `http.*` proxy or TLS, `include`, `credential.*`, `protocol.*`, askpass, ssh command).
   * The push carries the operator's GitHub credential, so such local config is refused, not followed.
   * The user's global config is the operator's own and stays.
   */
  async refuseLocalTransportConfig(): Promise<void> {
    const result = await this.run(
      [
        "config",
        "--show-scope",
        "--get-regexp",
        "^(url\\.|http\\.|https\\.|include\\.|includeif\\.|credential\\.|protocol\\.|core\\.askpass|core\\.sshcommand|remote\\.)",
      ],
      true,
    );
    const keys = result.stdout
      .toString("utf8")
      .split("\n")
      .map((line) => line.split(/\s+/))
      .filter(([scope]) => scope === "local" || scope === "worktree")
      .map(([, key]) => key ?? "")
      // A remote section is ordinary config (origin) unless its name looks like a URL or a path: Git treats a
      // push argument that names a configured remote as that remote, so `remote."https://github.com/o/r.git"`
      // would reroute this push.
      .filter((key) => !key.startsWith("remote.") || /[:/]/.test(key.slice("remote.".length, key.lastIndexOf("."))));
    if (keys.length)
      throw prError(
        "LOCAL_GIT_CONFIG_REFUSED",
        `The repository's own Git config changes where or how a push goes (${[...new Set(keys)].slice(0, 5).join(", ")}); pr publish does not push with the operator's credential through it.`,
        {
          suggestedAction: "Remove those keys from the repository's .git/config (or the worktree config), then rerun.",
        },
      );
  }
  /**
   * One ordinary push of the exact commit to the branch, never forced, with the repository's own pre-push hook
   * running. The source is `<sha>^{commit}`: a local branch or tag named like the SHA cannot stand in for it.
   * Only the publication budget (the signal) bounds it: the hook runs typecheck and focused tests.
   * The credential is the one `gh` uses for the REST calls of this publication, from the same environment;
   * nothing is written to Git config. The hook and the checks it starts are worktree code: they get the
   * environment an agent shell gets (`filterAgentRuntimeBaseEnv`), never the daemon's secrets.
   */
  async push(url: string, sha: string, head: string): Promise<{ code: number; output: string }> {
    if (!SHA.test(sha)) throw prError("GIT_FORMAT_UNSUPPORTED", "Expected a SHA-1 Git object.");
    const result = await runProcess(
      "git",
      [
        "--no-optional-locks",
        "--no-replace-objects",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "credential.helper=",
        "-c",
        "credential.helper=!gh auth git-credential",
        "-C",
        this.cwd,
        "push",
        "--porcelain",
        "--no-follow-tags",
        url,
        `${sha}^{commit}:refs/heads/${head}`,
      ],
      {
        env: publicationSubprocessEnv(this.env),
        signal: this.signal,
        captureStderr: true,
        processGroup: true,
        keepTail: true,
        timeoutMs: PUBLICATION_TIMEOUT_CEILING_MS,
        maxBytes: 1024 * 1024,
      },
    );
    return { code: result.code, output: result.stdout.toString("utf8") };
  }
  async isAncestor(ancestor: string, head: string): Promise<boolean> {
    const { code } = await this.run(["merge-base", "--is-ancestor", ancestor, head], true);
    if (code > 1)
      throw prError(
        "LOCAL_HISTORY_INCOMPLETE",
        "The remote branch commit is unavailable locally. Fetch and integrate it before publication.",
      );
    return code === 0;
  }
}

/**
 * The environment of every subprocess that talks to GitHub for a publication (gh REST calls and git push):
 * what an agent shell gets, so the REST calls and the push use the same credential source, and the hook a
 * push runs never sees the daemon's secrets.
 */
export function publicationSubprocessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...filterAgentRuntimeBaseEnv(env), GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };
}

const REAL_EMAIL = /^[^@\s<>]+@[^@\s<>.]+(\.[^@\s<>.]+)+$/;

/** Commits the remote lacks, newest first: what a push sends, and what the identity guard checks. */
export interface PlannedPush {
  commits: string[];
  objectCount: number;
  uploadBytes: number;
}

/**
 * Plans a push without any write and without one GitHub call per object: the commits are the ones reachable
 * from `head` that none of the `exclude` commits reaches. The caller passes only commits the selected
 * repository is known to hold (read from GitHub), never a local tracking ref on its own word. Their author and
 * committer must have a real e-mail; a placeholder identity (r@x) refuses before anything is sent.
 */
export async function planPush(git: LocalGit, head: string, exclude: Array<string | null>): Promise<PlannedPush> {
  const known: string[] = [];
  for (const sha of exclude) {
    if (!sha || !SHA.test(sha)) continue;
    if ((await git.run(["cat-file", "-e", `${sha}^{commit}`], true)).code === 0) known.push(sha);
  }
  const range = [head, "--not", ...known];
  const log = await git.text(["log", "--format=%H%x09%ae%x09%ce", ...range]);
  const commits: string[] = [];
  const refusedIdentity: { sha: string; roles: Set<"author" | "committer"> }[] = [];
  for (const line of log ? log.split("\n") : []) {
    const [sha = "", author = "", committer = "", ...rest] = line.split("\t");
    if (!SHA.test(sha) || rest.length)
      throw prError("LOCAL_GIT_INVALID", "Cannot read the commits this push would send.");
    commits.push(sha);
    const roles = new Set<"author" | "committer">();
    if (!REAL_EMAIL.test(author)) roles.add("author");
    if (!REAL_EMAIL.test(committer)) roles.add("committer");
    if (roles.size) refusedIdentity.push({ sha, roles });
  }
  if (commits.length > LIMITS.commits)
    throw prError("PUBLICATION_LIMIT", "Too many missing commits in this publication.");
  if (refusedIdentity.length) {
    const roles = new Set(refusedIdentity.flatMap((entry) => [...entry.roles]));
    throw prError("COMMIT_IDENTITY_INVALID", commitIdentityRefusalMessage(refusedIdentity), {
      actualSha: refusedIdentity[0]?.sha,
      ...(roles.size === 1 ? { identityRole: [...roles][0] } : {}),
      suggestedAction: COMMIT_IDENTITY_RECOVERY_ACTION,
    });
  }
  const objects = (await git.text(["rev-list", "--objects", ...range])).split("\n").filter(Boolean).length;
  const bytes = (await git.text(["rev-list", "--objects", "--disk-usage", ...range])) || "0";
  return { commits, objectCount: objects, uploadBytes: Number(bytes) };
}
