import { expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
      const run = (prefix: string, dir = "", setup = "") => {
        const command = snippets.find((s) => s.startsWith(prefix));
        if (!command) throw new Error(`missing ${prefix}`);
        const result = spawnSync(
          "sh",
          ["-ec", setup + command.replace("/tmp/review-", '"$TMPDIR"/review-') + (dir ? "" : '\nprintf %s "$d"')],
          {
            ...opts,
            env: { ...opts.env, d: dir },
            stdio: "pipe",
          },
        );
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`command failed (${result.status}): ${result.stderr}`);
        return result.stdout;
      };
      const d = run("d=$(mktemp");
      expect(d.startsWith(join(root, "review-repo-one-42-"))).toBe(true);
      const tree = join(d, "tree");
      const draft = join(d, "parecer");
      const file = d + ".md";
      const record = `REGISTRO: revisor=test lente=correção e spec sha=${sha} achados=/tmp/${file.slice(root.length + 1)}`;
      return {
        d,
        tree,
        draft,
        file,
        add: () => run("git worktree add", d),
        write: (text: string) => writeFileSync(draft, text, { flag: "wx" }),
        publish: (setup = "") => run("python3 ", d, setup),
        validate: () => expect(reviewMergeReportProblem(brief, record, sha)).toBeNull(),
        remove: () => run("git worktree remove", d),
        cleanup: () => run("rmdir ", d),
      };
    };
    const a = start(original);
    const b = start(reopened);
    expect(a.tree).not.toBe(b.tree);
    a.add();
    b.add();
    for (const attempt of [a, b]) expect(git("-C", attempt.tree, "rev-parse", "HEAD")).toBe(sha);
    b.write("replacement");
    b.publish();
    expect(existsSync(b.draft)).toBe(false);
    b.validate();
    b.remove();
    b.cleanup();
    expect(existsSync(b.d)).toBe(false);
    expect(existsSync(a.tree)).toBe(true);

    const refused = start(original);
    mkdirSync(refused.tree);
    writeFileSync(join(refused.tree, "existing"), "keep");
    expect(() => refused.add()).toThrow();
    expect(() => refused.cleanup()).toThrow();
    expect(readFileSync(join(refused.tree, "existing"), "utf8")).toBe("keep");
    const dirty = start(reopened);
    dirty.add();
    writeFileSync(join(dirty.tree, "dirty"), "keep");
    expect(() => dirty.remove()).toThrow();
    expect(() => dirty.cleanup()).toThrow();
    expect(readFileSync(join(dirty.tree, "dirty"), "utf8")).toBe("keep");
    rmSync(join(dirty.tree, "dirty"));
    dirty.remove();
    dirty.cleanup();

    const duplicate = start(original);
    duplicate.write("first");
    duplicate.publish();
    expect(existsSync(duplicate.draft)).toBe(false);
    duplicate.write("second");
    expect(() => duplicate.publish()).toThrow(/FileExistsError/);
    expect(readFileSync(duplicate.file, "utf8")).toBe("first");
    expect(readFileSync(duplicate.draft, "utf8")).toBe("second");
    for (const link of [false, true]) {
      const occupied = start(original);
      const dir = link ? join(occupied.d, "existing") : occupied.file;
      mkdirSync(dir);
      if (link) symlinkSync(dir, occupied.file);
      occupied.write("blocked");
      expect(() => occupied.publish()).toThrow(/FileExistsError/);
      expect(readdirSync(dir)).toEqual([]);
      expect(readFileSync(occupied.draft, "utf8")).toBe("blocked");
    }
    const partial = start(original);
    partial.write("linked");
    expect(() => partial.publish("unlink() { return 71; }; ")).toThrow(/failed \(71\)/);
    expect(statSync(partial.draft).ino).toBe(statSync(partial.file).ino);
    expect(readFileSync(partial.file, "utf8")).toBe("linked");
    expect(() => partial.cleanup()).toThrow();

    a.write("late");
    a.publish();
    expect(existsSync(a.draft)).toBe(false);
    a.validate();
    a.remove();
    a.cleanup();
    expect(existsSync(a.d)).toBe(false);
    expect(readFileSync(a.file, "utf8")).toBe("late");
    expect(readFileSync(b.file, "utf8")).toBe("replacement");
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
