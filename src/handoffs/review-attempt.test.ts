import { expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReviewerBrief, reviewMergeReportProblem } from "./review-dispatch.js";
import { buildFallbackBrief } from "./review-liveness.js";

it("runs the brief twice on the same lens and SHA, with the original finishing after its replacement", () => {
  const root = mkdtempSync(join(tmpdir(), "review-attempt-"));
  const opts = { cwd: root, encoding: "utf8" as const, env: { HOME: root, PATH: process.env.PATH, TMPDIR: root } };
  const git = (...args: string[]) => execFileSync("git", args, opts).trim();
  try {
    git("init", "-q");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "-qm", "fixture", "--allow-empty");
    const sha = git("rev-parse", "HEAD");
    const original = buildReviewerBrief({
      target: { repo: "example/repo-one", pr: 42, sha },
      gate: { name: "Quality Gate", checkRunId: 1, conclusion: "success", completedAt: null },
      authorSessionName: "author",
      authorModel: "writer",
      note: null,
      lens: "correctness",
    });
    const fallback = (prompt: string) =>
      buildFallbackBrief(prompt, { from: "first", to: "second", cause: "timeout", origin: "request" });
    const reopened = fallback(original);
    // Also upgrade the shared instructions of a review still open at rollout.
    expect(fallback(original.split("\nComo revisar:")[0] + "\nComo revisar:\nshared")).toBe(reopened);
    // Run the actual commands in the brief, redirecting only the temporary root.
    const start = (brief: string) => {
      const snippets = Array.from(brief.matchAll(/`([^`\n]+)`/g), (m) => m[1]!);
      const run = (prefix: string, dir = "") => {
        const command = snippets.find((s) => s.startsWith(prefix));
        if (!command) throw new Error(`missing ${prefix}`);
        return execFileSync(
          "sh",
          ["-ec", command.replace("/tmp/review-", '"$TMPDIR"/review-') + (dir ? "" : '\nprintf %s "$d"')],
          {
            ...opts,
            env: { ...opts.env, d: dir },
            stdio: "pipe",
          },
        );
      };
      const d = run("d=$(mktemp");
      expect(d.startsWith(join(root, "review-repo-one-42-"))).toBe(true);
      run("git worktree add", d);
      const tree = join(d, "tree");
      expect(git("-C", tree, "rev-parse", "HEAD")).toBe(sha);
      const publish = (text: string) => {
        writeFileSync(join(d, "parecer"), text, { flag: "wx" });
        run("ln ", d);
      };
      const file = d + ".md";
      const record = `REGISTRO: revisor=test lente=correção e spec sha=${sha} achados=/tmp/${file.slice(root.length + 1)}`;
      expect(reviewMergeReportProblem(brief, record, sha)).toBeNull();
      return { tree, file, publish, remove: () => run("git worktree remove", d) };
    };
    const a = start(original);
    const b = start(reopened);
    expect(a.tree).not.toBe(b.tree);
    b.publish("replacement");
    b.remove();
    expect(existsSync(a.tree)).toBe(true);
    expect(() => b.publish("duplicate")).toThrow();
    a.publish("late");
    a.remove();
    expect(readFileSync(a.file, "utf8")).toBe("late");
    expect(readFileSync(b.file, "utf8")).toBe("replacement");
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
