import { createHash } from "node:crypto";
import { COMMIT_IDENTITY_RECOVERY_ACTION, commitIdentityRefusalMessage, LIMITS, prError, SHA } from "./contracts.js";
import { PUBLICATION_TIMEOUT_CEILING_MS } from "./budget.js";
import { filterAgentRuntimeBaseEnv } from "../runtime/agent-env-policy.js";
import { runProcess } from "./process.js";

export interface GitSnapshot {
  head: string;
  sha: string;
  tree: string;
}
export interface TreeEntry {
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  path: string;
}
export const gitHash = (type: string, bytes: Buffer) =>
  createHash("sha1").update(`${type} ${bytes.length}\0`).update(bytes).digest("hex");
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
  async object(type: string, sha: string): Promise<Buffer> {
    if (!SHA.test(sha)) throw prError("GIT_FORMAT_UNSUPPORTED", "Expected a SHA-1 Git object.");
    const bytes = (await this.run(["cat-file", type, sha])).stdout;
    if (gitHash(type, bytes) !== sha)
      throw prError("GIT_OBJECT_MISMATCH", "Local Git object does not match its identity.", {
        expectedSha: sha,
        objectType: type,
      });
    return bytes;
  }
  async snapshot(repo: string): Promise<GitSnapshot> {
    if ((await this.text(["rev-parse", "--show-object-format"])) !== "sha1")
      throw prError("GIT_FORMAT_UNSUPPORTED", "Publication currently supports SHA-1 repositories only.");
    const head = await this.text(["symbolic-ref", "--quiet", "--short", "HEAD"]);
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
  async tree(sha: string, recursive = false): Promise<TreeEntry[]> {
    const bytes = (await this.run(["ls-tree", "-z", "--full-tree", ...(recursive ? ["-r", "-t"] : []), sha])).stdout;
    const entries: TreeEntry[] = [];
    let start = 0;
    for (let end = 0; end < bytes.length; end++) {
      if (bytes[end] !== 0) continue;
      const record = bytes.subarray(start, end);
      const tab = record.indexOf(9);
      const match = /^(100644|100755|120000|040000|160000) (blob|tree|commit) ([a-f0-9]{40})$/.exec(
        record.subarray(0, tab).toString("ascii"),
      );
      if (tab < 0 || !match) throw prError("GIT_FORMAT_UNSUPPORTED", "Unsupported Git tree entry.");
      const path = utf8(record.subarray(tab + 1));
      if (!path || (!recursive && path.includes("/")))
        throw prError("GIT_FORMAT_UNSUPPORTED", "Unsupported Git tree path.");
      entries.push({ mode: match[1]!, type: match[2] as TreeEntry["type"], sha: match[3]!, path });
      start = end + 1;
    }
    if (start !== bytes.length) throw prError("GIT_FORMAT_UNSUPPORTED", "Truncated Git tree output.");
    return entries;
  }
  /**
   * One ordinary push of the exact commit to the branch, never forced, with the repository's own pre-push hook
   * running. Only the publication budget (the signal) bounds it: the hook runs typecheck and focused tests.
   * The credential is the one `gh` already uses for this publication; nothing is written to Git config.
   * The hook and the checks it starts are worktree code: they get the environment an agent shell gets
   * (`filterAgentRuntimeBaseEnv`), never the daemon's secrets.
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
        `${sha}:refs/heads/${head}`,
      ],
      {
        env: { ...filterAgentRuntimeBaseEnv(this.env), GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
        signal: this.signal,
        captureStderr: true,
        processGroup: true,
        timeoutMs: PUBLICATION_TIMEOUT_CEILING_MS,
        maxBytes: 4 * 1024 * 1024,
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

const REAL_EMAIL = /^[^@\s<>]+@[^@\s<>.]+(\.[^@\s<>.]+)+$/;

function person(line: string) {
  const match = /^(.*) <([^<>\n]+)> (-?\d+) ([+-])(\d{2})(\d{2})$/.exec(line);
  if (!match || !match[1] || Number(match[5]) > 23 || Number(match[6]) > 59)
    throw prError("GIT_FORMAT_UNSUPPORTED", "Unsupported Git author or committer header.");
  const seconds = Number(match[3]);
  const offset = (Number(match[5]) * 60 + Number(match[6])) * 60 * (match[4] === "+" ? 1 : -1);
  const date = new Date((seconds + offset) * 1000);
  if (
    !Number.isSafeInteger(seconds) ||
    !Number.isFinite(date.getTime()) ||
    date.getUTCFullYear() < 1 ||
    date.getUTCFullYear() > 9999
  )
    throw prError("GIT_FORMAT_UNSUPPORTED", "Unsupported Git timestamp.");
  return {
    name: match[1],
    email: match[2],
    date: `${date.toISOString().slice(0, 19)}${match[4]}${match[5]}:${match[6]}`,
  };
}

export function parseCommit(bytes: Buffer): { tree: string; parents: string[]; payload: Record<string, unknown> } {
  const raw = utf8(bytes);
  const boundary = raw.indexOf("\n\n");
  if (boundary < 0) throw prError("GIT_FORMAT_UNSUPPORTED", "Commit has no message boundary.");
  const headers = raw.slice(0, boundary).split("\n");
  const tree = headers.shift()?.replace(/^tree /, "") ?? "";
  const parents: string[] = [];
  while (headers[0]?.startsWith("parent ")) parents.push(headers.shift()!.slice(7));
  if (
    !SHA.test(tree) ||
    parents.some((value) => !SHA.test(value)) ||
    headers.length !== 2 ||
    !headers[0]?.startsWith("author ") ||
    !headers[1]?.startsWith("committer ")
  )
    throw prError(
      "GIT_FORMAT_UNSUPPORTED",
      "Missing commits must use conventional headers without signatures, encoding headers or merge tags. No commit will be rewritten.",
    );
  return {
    tree,
    parents,
    payload: {
      tree,
      parents,
      author: person(headers[0].slice(7)),
      committer: person(headers[1].slice(10)),
      message: raw.slice(boundary + 2),
    },
  };
}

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
