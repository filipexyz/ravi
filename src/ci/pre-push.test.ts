import { expect, it } from "bun:test";
import { YAML } from "bun";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type WorkflowJob = {
  env?: Record<string, string>;
  steps: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
};

for (const [workflow, jobName, command, stateName] of [
  ["ci.yml", "tests", "bun run test:shard", "ravi-ci-state"],
  ["sdk-release.yml", "release", "git push origin", "ravi-sdk-release-state"],
  ["voice-release.yml", "release", "git push origin", "ravi-voice-release-state"],
] as const) {
  it(`${workflow} supplies temporary state to the suite and Git hooks`, () => {
    const document = YAML.parse(
      readFileSync(resolve(import.meta.dir, "../../.github/workflows", workflow), "utf8"),
    ) as {
      jobs: Record<string, WorkflowJob>;
    };
    const job = document.jobs[jobName]!;
    const isolationIndex = job.steps.findIndex((step) => step.name === "Isolate Ravi state");
    expect(isolationIndex).toBeGreaterThanOrEqual(0);
    const isolation = job.steps[isolationIndex]!;
    expect(isolation.run).toBeDefined();
    expect(isolation).not.toHaveProperty("if");
    expect(isolation).not.toHaveProperty("continue-on-error");
    const firstSourceCommand = job.steps.findIndex((step) => /\bbun\b/.test(step.run ?? ""));
    expect(firstSourceCommand).toBeGreaterThan(isolationIndex);
    const checkSteps = job.steps.filter((step) => step.run?.includes(command));
    expect(checkSteps.length).toBeGreaterThan(0);
    expect(job.env?.RAVI_STATE_DIR).toBeUndefined();
    for (const step of job.steps) {
      expect(step.env?.RAVI_STATE_DIR).toBeUndefined();
    }

    const dir = mkdtempSync(join(tmpdir(), "ravi-workflow-state with space-"));
    try {
      const envFile = join(dir, "github-env");
      const stepEnv: NodeJS.ProcessEnv = { ...process.env, RUNNER_TEMP: dir, GITHUB_ENV: envFile };
      delete stepEnv.RAVI_STATE_DIR;
      const setup = spawnSync("bash", ["-e", "-c", isolation.run!], {
        encoding: "utf8",
        env: stepEnv,
        timeout: 10_000,
      });
      expect(setup.status).toBe(0);
      expect(setup.stderr).toBe("");
      // Load the output exactly as the runner does for later steps. A plain
      // shell export would not survive this step and must fail the regression.
      const assignments = readFileSync(envFile, "utf8").trim().split("\n");
      const expectedStateDir = join(dir, stateName);
      expect(assignments).toEqual([`RAVI_STATE_DIR=${expectedStateDir}`]);
      const stateDir = assignments[0]!.slice("RAVI_STATE_DIR=".length);
      const log = join(dir, "checks");
      // Exercise the real hook with a cheap checker in place of Bun. A hook
      // that drops/overwrites the workflow's selection must fail here.
      writeFileSync(
        join(dir, "bun"),
        `#!/bin/sh
set -eu
test "\${RAVI_STATE_DIR:-}" = "$EXPECTED_STATE_DIR"
mkdir -p "$RAVI_STATE_DIR"
printf '%s\\n' "$*" >> "$HOOK_CALL_LOG"
`,
        { mode: 0o755 },
      );
      const result = spawnSync("bash", [resolve(import.meta.dir, "../../.githooks/pre-push")], {
        cwd: resolve(import.meta.dir, "../.."),
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          GITHUB_ACTIONS: "true",
          RAVI_STATE_DIR: stateDir,
          EXPECTED_STATE_DIR: stateDir,
          HOOK_CALL_LOG: log,
        },
        timeout: 10_000,
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "run sdk:check",
        "run build",
        "run typecheck",
        "run test",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

it("does not leak the hook's Git repository or Ravi runtime identity into checks", () => {
  const dir = mkdtempSync(join(tmpdir(), "ravi-pre-push-env-"));
  try {
    const log = join(dir, "calls");
    writeFileSync(
      join(dir, "bun"),
      `#!/bin/sh
if env | grep -Eq '^(GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|PREFIX|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)|RAVI_CONTEXT_KEY|RAVI_SESSION_NAME)='; then
  exit 42
fi
printf '%s\\n' "$*" >> "$HOOK_CALL_LOG"
`,
      { mode: 0o755 },
    );
    const result = spawnSync("bash", [resolve(import.meta.dir, "../../.githooks/pre-push")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        HOOK_CALL_LOG: log,
        GIT_DIR: join(dir, "wrong.git"),
        GIT_WORK_TREE: join(dir, "wrong-worktree"),
        GIT_INDEX_FILE: join(dir, "wrong-index"),
        GIT_COMMON_DIR: join(dir, "wrong-common"),
        GIT_PREFIX: "wrong-prefix/",
        RAVI_CONTEXT_KEY: "synthetic-context",
        RAVI_SESSION_NAME: "synthetic-session",
        GITHUB_ACTIONS: "",
      },
      input: "",
      timeout: 10_000,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    // Outside GitHub Actions the hook is light: no build and no whole suite.
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["run sdk:check", "run typecheck"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const HOOK = resolve(import.meta.dir, "../../.githooks/pre-push");

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.test",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.test",
    },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function lightFixture() {
  const dir = mkdtempSync(join(tmpdir(), "ravi-pre-push-light-"));
  const repo = join(dir, "repo");
  git(dir, ["init", "-q", "-b", "dev", repo]);
  const write = (path: string, body: string) => {
    const full = join(repo, path);
    spawnSync("mkdir", ["-p", join(full, "..")]);
    writeFileSync(full, body);
  };
  write("src/a.ts", "export const a = 1;\n");
  write("src/a.test.ts", "// a\n");
  write("src/b.ts", "export const b = 1;\n");
  write("src/c.ts", "export const c = 1;\n");
  write("src/c.extra.test.ts", "// c\n");
  write("src/untouched.test.ts", "// untouched\n");
  write("docs/readme.md", "x\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  write("src/a.ts", "export const a = 2;\n");
  write("src/b.ts", "export const b = 2;\n");
  write("src/c.ts", "export const c = 2;\n");
  write("src/d.test.ts", "// d\n");
  write("docs/readme.md", "y\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "change"]);
  const head = git(repo, ["rev-parse", "HEAD"]);
  const log = join(dir, "calls");
  writeFileSync(
    join(dir, "bun"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$HOOK_CALL_LOG"
if [ -n "\${FAIL_ON:-}" ] && [ "$*" = "$FAIL_ON" ]; then exit 7; fi
`,
    { mode: 0o755 },
  );
  const run = (input: string, extraEnv: Record<string, string> = {}) =>
    spawnSync("bash", [HOOK], {
      cwd: repo,
      encoding: "utf8",
      input,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOOK_CALL_LOG: log, GITHUB_ACTIONS: "", ...extraEnv },
      timeout: 20_000,
    });
  const calls = () => readFileSync(log, "utf8").trim().split("\n");
  return { dir, repo, base, head, run, calls };
}

it("outside GitHub Actions runs only the tests next to the files the push changes", () => {
  const f = lightFixture();
  try {
    const result = f.run(`refs/heads/x ${f.head} refs/heads/x ${f.base}\n`);
    expect(result.status).toBe(0);
    expect(f.calls()).toEqual([
      "run sdk:check",
      "run typecheck",
      "test src/a.test.ts",
      "test src/c.extra.test.ts",
      "test src/d.test.ts",
    ]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it("a new branch diffs from its merge base with origin/dev", () => {
  const f = lightFixture();
  try {
    git(f.repo, ["update-ref", "refs/remotes/origin/dev", f.base]);
    const zero = "0".repeat(40);
    const result = f.run(`refs/heads/x ${f.head} refs/heads/x ${zero}\n`);
    expect(result.status).toBe(0);
    expect(f.calls()).toEqual([
      "run sdk:check",
      "run typecheck",
      "test src/a.test.ts",
      "test src/c.extra.test.ts",
      "test src/d.test.ts",
    ]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it("a failing focused test blocks the push", () => {
  const f = lightFixture();
  try {
    const result = f.run(`refs/heads/x ${f.head} refs/heads/x ${f.base}\n`, { FAIL_ON: "test src/c.extra.test.ts" });
    expect(result.status).not.toBe(0);
    expect(f.calls()).not.toContain("test src/d.test.ts");
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it("inside GitHub Actions keeps the full chain whatever the push changes", () => {
  const f = lightFixture();
  try {
    const result = f.run(`refs/heads/x ${f.head} refs/heads/x ${f.base}\n`, { GITHUB_ACTIONS: "true" });
    expect(result.status).toBe(0);
    expect(f.calls()).toEqual(["run sdk:check", "run build", "run typecheck", "run test"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it("outside GitHub Actions the checks never use the state the hook inherits", () => {
  const f = lightFixture();
  try {
    writeFileSync(
      join(f.dir, "bun"),
      `#!/bin/sh
test "\${RAVI_STATE_DIR:-}" != "/inherited/real/state" || exit 9
printf '%s\\n' "$*" >> "$HOOK_CALL_LOG"
`,
      { mode: 0o755 },
    );
    const result = f.run("", { RAVI_STATE_DIR: "/inherited/real/state" });
    expect(result.status).toBe(0);
    expect(f.calls()).toEqual(["run sdk:check", "run typecheck"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it("a pushed commit that is not the checkout runs no focused tests, and says so", () => {
  const f = lightFixture();
  try {
    git(f.repo, ["checkout", "-q", f.base]);
    const result = f.run(`refs/heads/x ${f.head} refs/heads/x ${f.base}\n`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("is not the checked-out HEAD");
    expect(f.calls()).toEqual(["run sdk:check", "run typecheck"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it("leaves to CI a file the suite runs with its own runner flags, without blocking the push", () => {
  const f = lightFixture();
  try {
    writeFileSync(
      join(f.repo, "package.json"),
      JSON.stringify({
        scripts: {
          t: "bun test --preload ./src/test/isolated-runtime-preload.ts src/a.test.ts && bun test src/c.extra.test.ts",
        },
      }),
    );
    git(f.repo, ["add", "-A"]);
    git(f.repo, ["commit", "-q", "-m", "scripts"]);
    const head = git(f.repo, ["rev-parse", "HEAD"]);
    const result = f.run(`refs/heads/x ${head} refs/heads/x ${f.base}\n`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("1 focused test file(s) run with their own runner flags in PR CI");
    expect(f.calls()).toEqual(["run sdk:check", "run typecheck", "test src/c.extra.test.ts", "test src/d.test.ts"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it("runs only sdk:check and typecheck when the selection passes the cap", () => {
  const f = lightFixture();
  try {
    for (let i = 0; i < 51; i++) {
      writeFileSync(join(f.repo, `src/m${i}.ts`), "export {};\n");
      writeFileSync(join(f.repo, `src/m${i}.test.ts`), "// m\n");
    }
    git(f.repo, ["add", "-A"]);
    git(f.repo, ["commit", "-q", "-m", "many"]);
    const head = git(f.repo, ["rev-parse", "HEAD"]);
    const result = f.run(`refs/heads/x ${head} refs/heads/x ${f.head}\n`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Focused tests skipped (51 focused test files, more than 50)");
    expect(f.calls()).toEqual(["run sdk:check", "run typecheck"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it("a deleted or renamed source still runs the tests that remain next to both of its paths", () => {
  const f = lightFixture();
  try {
    spawnSync("mkdir", ["-p", join(f.repo, "src/y")]);
    writeFileSync(join(f.repo, "src/y/b.test.ts"), "// y\n");
    git(f.repo, ["add", "-A"]);
    git(f.repo, ["commit", "-q", "-m", "y"]);
    const base = git(f.repo, ["rev-parse", "HEAD"]);
    git(f.repo, ["rm", "-q", "src/c.ts"]);
    git(f.repo, ["mv", "src/b.ts", "src/y/b.ts"]);
    git(f.repo, ["commit", "-q", "-m", "delete and rename"]);
    const head = git(f.repo, ["rev-parse", "HEAD"]);
    const result = f.run(`refs/heads/x ${head} refs/heads/x ${base}\n`);
    expect(result.status).toBe(0);
    expect(f.calls()).toEqual(["run sdk:check", "run typecheck", "test src/c.extra.test.ts", "test src/y/b.test.ts"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

it("with no merge base, runs only sdk:check and typecheck and says the tests stay with CI", () => {
  const f = lightFixture();
  try {
    const zero = "0".repeat(40);
    const result = f.run(`refs/heads/x ${f.head} refs/heads/x ${zero}\n`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Focused tests skipped (no merge base with origin/dev");
    expect(f.calls()).toEqual(["run sdk:check", "run typecheck"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
