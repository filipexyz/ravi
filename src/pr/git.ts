import { createHash } from "node:crypto";
import { COMMIT_IDENTITY_RECOVERY_ACTION, commitIdentityRefusalMessage, LIMITS, prError, SHA } from "./contracts.js";
import { commitSchema, oidSchema, optionalRequest, parseGithub, type GithubRequest } from "./github.js";
import { publicationRequestTimeoutMs } from "./budget.js";
import { concurrencyLimit, PUBLICATION_CONCURRENCY } from "./concurrency.js";
import { runProcess } from "./process.js";

export interface GitObject {
  sha: string;
  type: "blob" | "tree" | "commit";
  bytes: number;
  payload: Record<string, unknown>;
  /** Where the object first appears in the published tree, so a refusal names the file. */
  path?: string;
}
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
  async run(args: string[], allowFailure = false, input?: string, maxBytes?: number) {
    const result = await runProcess(
      "git",
      ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", "-C", this.cwd, ...args],
      // A batched read carries `maxBytes`: its deadline grows with them, like a GitHub request's.
      { env: this.env, signal: this.signal, input, maxBytes, timeoutMs: publicationRequestTimeoutMs(maxBytes ?? 0) },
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
  /** Type and size of each object, from one `git cat-file --batch-check`. */
  async batchCheck(shas: string[]): Promise<Map<string, { type: string; size: number }>> {
    const result = new Map<string, { type: string; size: number }>();
    if (!shas.length) return result;
    for (const sha of shas) if (!SHA.test(sha)) throw prError("GIT_FORMAT_UNSUPPORTED", "Expected a SHA-1 Git object.");
    const lines = (await this.run(["cat-file", "--batch-check"], false, `${shas.join("\n")}\n`)).stdout
      .toString("ascii")
      .split("\n");
    for (const [index, sha] of shas.entries()) {
      const match = /^([a-f0-9]{40}) (blob|tree|commit|tag) (\d+)$/.exec(lines[index] ?? "");
      if (!match || match[1] !== sha)
        throw prError(
          "LOCAL_GIT_INVALID",
          "Cannot read the requested worktree or Git object. Check branch, local history and origin.",
        );
      result.set(sha, { type: match[2]!, size: Number(match[3]) });
    }
    return result;
  }
  /** The content of each object, from one `git cat-file --batch`, each checked against its identity. */
  async batchRead(shas: string[], sizes: Map<string, { type: string; size: number }>): Promise<Map<string, Buffer>> {
    const result = new Map<string, Buffer>();
    if (!shas.length) return result;
    let total = 0;
    for (const sha of shas) total += sizes.get(sha)!.size;
    if (total > LIMITS.bytes)
      throw prError(
        "PUBLICATION_LIMIT",
        "Publication exceeds the object or byte limit; split the branch into smaller publications.",
      );
    const out = (
      await this.run(["cat-file", "--batch"], false, `${shas.join("\n")}\n`, total + shas.length * 128 + 1024)
    ).stdout;
    let at = 0;
    for (const sha of shas) {
      const newline = out.indexOf(10, at);
      const header = newline < 0 ? "" : out.subarray(at, newline).toString("ascii");
      const match = /^([a-f0-9]{40}) (blob|tree|commit|tag) (\d+)$/.exec(header);
      const size = match ? Number(match[3]) : -1;
      if (!match || match[1] !== sha || newline + 1 + size >= out.length + 1)
        throw prError(
          "LOCAL_GIT_INVALID",
          "Cannot read the requested worktree or Git object. Check branch, local history and origin.",
        );
      const bytes = Buffer.from(out.subarray(newline + 1, newline + 1 + size));
      if (bytes.length !== size || gitHash(match[2]!, bytes) !== sha)
        throw prError("GIT_OBJECT_MISMATCH", "Local Git object does not match its identity.", {
          expectedSha: sha,
          objectType: match[2],
        });
      result.set(sha, bytes);
      at = newline + 1 + size + 1;
    }
    return result;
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

/** Immutable objects in dependency order. No writes, including during a dry-run. */
export async function planObjects(
  git: LocalGit,
  request: GithubRequest,
  repo: string,
  head: string,
  concurrency = PUBLICATION_CONCURRENCY,
): Promise<GitObject[]> {
  const known = new Set<string>();
  const seen = new Set<string>();
  const objects: GitObject[] = [];
  const commits: { sha: string; bytes: Buffer; parsed: ReturnType<typeof parseCommit> }[] = [];
  const refusedIdentity: { sha: string; roles: Set<"author" | "committer"> }[] = [];
  let totalBytes = 0;
  let walked = 0;
  const add = (object: GitObject) => {
    totalBytes += object.bytes;
    if (objects.length >= LIMITS.objects || totalBytes > LIMITS.bytes)
      throw prError(
        "PUBLICATION_LIMIT",
        "Publication exceeds the object or byte limit; split the branch into smaller publications.",
      );
    objects.push(object);
    known.add(object.sha);
  };
  const walkCommit = async (sha: string): Promise<void> => {
    if (seen.has(sha)) return;
    seen.add(sha);
    if (++walked > LIMITS.commits + 20)
      throw prError("PUBLICATION_LIMIT", "Commit ancestry exceeds the publication limit.");
    const remote = await optionalRequest(request, `repos/${repo}/git/commits/${sha}`);
    if (remote !== null) {
      const commit = parseGithub(commitSchema, remote);
      const tree = await git.text(["rev-parse", `${sha}^{tree}`]);
      if (commit.sha !== sha || commit.tree.sha !== tree)
        throw prError("GIT_OBJECT_MISMATCH", "Remote commit differs from its local object.", {
          expectedSha: sha,
          actualSha: commit.sha,
          objectType: "commit",
        });
      known.add(sha);
      known.add(tree);
      for (const entry of await git.tree(tree, true)) known.add(entry.sha);
      return;
    }
    const bytes = await git.object("commit", sha);
    const parsed = parseCommit(bytes);
    if (!parsed.parents.length)
      throw prError(
        "LOCAL_HISTORY_INCOMPLETE",
        "A shared remote ancestor is required; initial repository publication is unsupported.",
      );
    const badRoles = new Set<"author" | "committer">();
    for (const role of ["author", "committer"] as const)
      if (!REAL_EMAIL.test((parsed.payload[role] as { email: string }).email)) badRoles.add(role);
    if (badRoles.size) refusedIdentity.push({ sha, roles: badRoles });
    for (const parent of parsed.parents) await walkCommit(parent);
    commits.push({ sha, bytes, parsed });
    if (commits.length > LIMITS.commits)
      throw prError("PUBLICATION_LIMIT", "Too many missing commits in this publication.");
  };
  await walkCommit(head);
  if (refusedIdentity.length) {
    const roles = new Set(refusedIdentity.flatMap((entry) => [...entry.roles]));
    throw prError("COMMIT_IDENTITY_INVALID", commitIdentityRefusalMessage(refusedIdentity), {
      actualSha: refusedIdentity[0]?.sha,
      ...(roles.size === 1 ? { identityRole: [...roles][0] } : {}),
      suggestedAction: COMMIT_IDENTITY_RECOVERY_ACTION,
    });
  }
  // Every tree of every missing commit, from one recursive listing per root tree: no `git ls-tree` per tree.
  const children = new Map<string, TreeEntry[]>();
  const firstPath = new Map<string, string>();
  for (const commit of commits) {
    const root = commit.parsed.tree;
    if (children.has(root) || known.has(root)) continue;
    children.set(root, []);
    // Paths whose tree is listed for the first time here; a tree already indexed elsewhere keeps its entries.
    const filling = new Map<string, string>([["", root]]);
    for (const entry of await git.tree(root, true)) {
      const slash = entry.path.lastIndexOf("/");
      const parentPath = slash < 0 ? "" : entry.path.slice(0, slash);
      const parent = filling.get(parentPath);
      if (!firstPath.has(entry.sha)) firstPath.set(entry.sha, entry.path);
      if (entry.type === "tree" && parent !== undefined && !children.has(entry.sha)) {
        children.set(entry.sha, []);
        filling.set(entry.path, entry.sha);
      }
      if (parent !== undefined)
        children
          .get(parent)!
          .push({ mode: entry.mode, type: entry.type, sha: entry.sha, path: entry.path.slice(slash + 1) });
    }
  }
  // Ask GitHub which of those objects it lacks, a bounded number of requests at a time. A tree GitHub
  // already holds covers its whole subtree, so nothing below it is asked about.
  const limit = concurrencyLimit(concurrency);
  const missing = new Map<string, "tree" | "blob">();
  const visits = new Map<string, Promise<void>>();
  let stopped: unknown;
  // A failure is recorded inside the request's own slot, before the slot passes to a waiting request:
  // once one request failed, no request that was still queued is sent.
  const stop = (error: unknown) => {
    stopped ??= error;
    return error;
  };
  const visit = (type: "tree" | "blob", sha: string): Promise<void> => {
    if (known.has(sha)) return Promise.resolve();
    const pending = visits.get(sha);
    if (pending) return pending;
    const run = (async () => {
      if (stopped) throw stopped;
      const exists = await limit(async () => {
        if (stopped) throw stopped;
        try {
          const remote = await optionalRequest(
            request,
            `repos/${repo}/git/${type === "tree" ? "trees" : "blobs"}/${sha}`,
          );
          if (remote !== null && parseGithub(oidSchema, remote).sha !== sha)
            throw prError("GIT_OBJECT_MISMATCH", "Remote object identity does not match.", {
              expectedSha: sha,
              objectType: type,
            });
          return remote !== null;
        } catch (error) {
          throw stop(error);
        }
      });
      if (exists) {
        known.add(sha);
        return;
      }
      missing.set(sha, type);
      if (missing.size + commits.length > LIMITS.objects)
        throw stop(
          prError(
            "PUBLICATION_LIMIT",
            "Publication exceeds the object or byte limit; split the branch into smaller publications.",
          ),
        );
      if (type === "blob") return;
      const entries = children.get(sha);
      if (!entries)
        throw stop(prError("LOCAL_GIT_INVALID", "A tree of the published history is missing from its listing."));
      // A new submodule is refused before any child request starts.
      if (entries.some((entry) => entry.type === "commit" && !known.has(entry.sha)))
        throw stop(prError("GIT_FORMAT_UNSUPPORTED", "Publishing new submodules is unsupported."));
      await Promise.all(entries.flatMap((entry) => (entry.type === "commit" ? [] : [visit(entry.type, entry.sha)])));
    })();
    // Every visit is observed here, so none can end as an unhandled rejection; callers still see its error.
    // no-cause: The rejection stays on `run` for every caller; this handler only records it as the stop.
    run.catch((error: unknown) => stop(error));
    visits.set(sha, run);
    return run;
  };
  const roots = commits.map((commit) => visit("tree", commit.parsed.tree));
  try {
    await Promise.all(roots);
  } catch (error) {
    // Drain: every read already sent settles before the publication reports the failure.
    for (let size = -1; size !== visits.size; ) {
      size = visits.size;
      await Promise.allSettled(visits.values());
    }
    throw error;
  }
  // Sizes first, so a limit refuses before any content is read; then every missing object in one read.
  const ids = [...missing.keys()];
  const sizes = await git.batchCheck(ids);
  for (const sha of ids) {
    const info = sizes.get(sha)!;
    if (info.type !== missing.get(sha))
      throw prError("GIT_OBJECT_MISMATCH", "Local Git object type differs from its tree entry.", {
        expectedSha: sha,
        objectType: missing.get(sha),
      });
    if (info.type === "blob" && info.size > LIMITS.blobBytes)
      throw prError("PUBLICATION_LIMIT", "A blob exceeds the publication size limit.");
  }
  const contents = await git.batchRead(ids, sizes);
  const emitted = new Set<string>();
  const emit = (sha: string) => {
    const type = missing.get(sha);
    if (!type || emitted.has(sha)) return;
    emitted.add(sha);
    const bytes = contents.get(sha)!;
    const path = firstPath.get(sha);
    if (type === "blob") {
      if (bytes.subarray(0, 100).toString("utf8").startsWith("version https://git-lfs.github.com/spec/v1"))
        throw prError("GIT_FORMAT_UNSUPPORTED", "Uploading missing Git LFS objects is unsupported.");
      add({
        type,
        sha,
        bytes: bytes.length,
        payload: { content: bytes.toString("base64"), encoding: "base64" },
        ...(path ? { path } : {}),
      });
      return;
    }
    const entries = children.get(sha)!;
    for (const entry of entries) if (entry.type !== "commit") emit(entry.sha);
    add({ type, sha, bytes: bytes.length, payload: { tree: entries }, ...(path ? { path } : {}) });
  };
  // Dependency order: every blob before the trees that name it, every tree before its commit, parents first.
  for (const commit of commits) {
    emit(commit.parsed.tree);
    add({ type: "commit", sha: commit.sha, bytes: commit.bytes.length, payload: commit.parsed.payload });
  }
  return objects;
}
