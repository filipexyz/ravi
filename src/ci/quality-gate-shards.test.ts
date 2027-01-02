import { expect, it } from "bun:test";
import { YAML } from "bun";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { collectScriptInvocations, listRepoFiles } from "./test-discovery.js";
import { isDocsFastPathDiff } from "./docs-fast-path.js";
import { resolve } from "node:path";

type WorkflowJob = {
  name?: string;
  if?: string;
  needs?: string | string[];
  strategy?: { matrix?: { shard?: number[] } };
  steps?: Array<{
    id?: string;
    name?: string;
    run?: string;
    uses?: string;
    with?: Record<string, unknown>;
    env?: Record<string, string>;
  }>;
};

const root = resolve(import.meta.dir, "../..");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};
const workflow = YAML.parse(readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")) as {
  jobs: Record<string, WorkflowJob>;
};

// Jobs that run in CI but are deliberately not part of the required gate
// (they need macOS runners or a Node container, and were never required).
// Naming them here makes a new or renamed job fail this test until someone
// decides whether it gates.
// `changes` is gated: it decides which of the extra jobs a pull request runs and whether the pull request is
// documentation only (then `docs-tests` runs instead of `tests`, `swift` and `whatsapp-native-loop`).
const NOT_GATED = ["managed-runtime-launcher", "retained-preload", "sdk-node18-platform"];

const shardScripts = Object.keys(pkg.scripts)
  .filter((name) => /^test:shard-\d+$/.test(name))
  .sort((a, b) => Number(a.split("-").pop()) - Number(b.split("-").pop()));

it("`bun run test` is exactly the union of the CI shards", () => {
  expect(shardScripts.length).toBeGreaterThan(1);
  expect(shardScripts).toEqual(shardScripts.map((_, i) => `test:shard-${i + 1}`));
  // A shard script that `test` does not run (or runs twice) is a test left out
  // of, or duplicated across, the local and CI runs.
  expect(pkg.scripts.test!.split(" && ")).toEqual(shardScripts.map((name) => `bun run ${name}`));
  const segments = shardScripts.flatMap((name) => pkg.scripts[name]!.split(" && "));
  for (const name of shardScripts) expect(pkg.scripts[name]!.trim()).not.toBe("");
  expect(new Set(segments).size).toBe(segments.length);
});

it("keeps the recovery controls on their own shard and runs every host command once", () => {
  const files = listRepoFiles(root);
  const commands = (name: string) => collectScriptInvocations(name, pkg.scripts, files);
  const host = commands("test:runtime-host");
  const recovery = commands("test:shard-2");
  const controls = commands("test:shard-7");
  expect(controls).toHaveLength(1);
  expect(controls[0]!.filters).toEqual(["src/runtime/recovery-controls.test.ts"]);
  expect(controls[0]!.supervised).toBe(true);
  expect(host.at(-1)!.filters).toEqual(controls[0]!.filters);
  // Use the parsed filters. The command description is truncated for diagnostics.
  expect(recovery).toHaveLength(2);
  expect(recovery[0]!.filters).toContain("src/runtime/disk-guard.test.ts");
  expect(recovery[1]!.filters).toContain("src/runtime/credential-wait-dispatcher.test.ts");
  expect(recovery.map((test) => test.filters)).toEqual(host.slice(0, 2).map((test) => test.filters));
  const all = shardScripts.flatMap(commands);
  for (const test of host) {
    const matches = all.filter((candidate) => isDeepStrictEqual(candidate.filters, test.filters));
    expect(matches, test.origin).toHaveLength(1);
    expect(matches[0]!.supervised).toBe(true);
  }
});

it("CI runs every shard exactly once", () => {
  const tests = workflow.jobs.tests!;
  expect(tests.strategy?.matrix?.shard).toEqual(shardScripts.map((_, i) => i + 1));
  // The unsharded job had full history; tests that read git tags need it too.
  const checkout = tests.steps!.find((step) => step.uses?.startsWith("actions/checkout@"));
  expect(checkout?.with?.["fetch-depth"]).toBe(0);
  const runs = tests.steps!.filter((step) => step.run?.includes("bun run test:shard"));
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression the workflow must contain, not a template
  expect(runs.map((step) => step.run!.trim())).toEqual(["bun run test:shard-${{ matrix.shard }}"]);
  // The sharded job must not also run the unsharded chain.
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      expect(/\bbun run test(\s|$)/.test(step.run ?? ""), `${id}: ${step.name}`).toBe(false);
    }
  }
});

it("every gated job that runs bun isolates Ravi state before its first bun command", () => {
  for (const [id, job] of Object.entries(workflow.jobs)) {
    // `changes` only runs git and grep (the word "bun" there is a file name in a path list), and the gate runs jq.
    if (NOT_GATED.includes(id) || id === "quality-gate" || id === "changes") continue;
    const steps = job.steps ?? [];
    const firstBun = steps.findIndex((step) => /\bbun\b/.test(step.run ?? ""));
    if (firstBun < 0) continue;
    const isolation = steps.findIndex((step) => step.name === "Isolate Ravi state");
    expect(isolation, id).toBeGreaterThanOrEqual(0);
    expect(isolation, id).toBeLessThan(firstBun);
  }
});

it("Quality Gate fails unless every gated job succeeded", () => {
  const gate = workflow.jobs["quality-gate"]!;
  // Required status checks match the job's display name.
  expect(gate.name).toBe("Quality Gate");
  // A skipped gate counts as passing for a required check.
  expect(gate.if).toBe("always()");

  for (const id of NOT_GATED) expect(workflow.jobs[id], id).toBeDefined();
  const gated = Object.keys(workflow.jobs)
    .filter((id) => id !== "quality-gate" && !NOT_GATED.includes(id))
    .sort();
  expect([...(gate.needs as string[])].sort()).toEqual(gated);
  expect(gated).toContain("tests");
  expect(gated).toContain("changes");
  expect(gated).toContain("docs-tests");
  expect(gated).toContain("console");
  expect(gated).toContain("console-cloud");

  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression the workflow must contain, not a template
  const verdict = gate.steps!.find((step) => step.env?.NEEDS === "${{ toJSON(needs) }}");
  expect(verdict).toBeDefined();
  // The count is pinned so a dropped dependency cannot pass silently, and the program is a jq -e that must exit 0.
  expect(verdict!.run).toContain(`length == ${gated.length}`);
  expect(verdict!.run).toContain("jq -e");
});

// The Quality Gate verdict program, run for real over every combination of results: `docs-only` decides which side
// of `docs-tests` vs `tests`/`swift`/`whatsapp-native-loop` must have run and which must have been skipped. The code
// side (not documentation only) keeps the old rule: every gated test job must have succeeded.
const gateVerdict = (needs: Record<string, { result: string; outputs?: object }>) => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression the workflow must contain, not a template
  const verdict = workflow.jobs["quality-gate"]!.steps!.find((step) => step.env?.NEEDS === "${{ toJSON(needs) }}")!;
  const program = verdict.run!.match(/jq -e '([\s\S]*?)' > \/dev\/null/)![1]!;
  // A change to the shape of the step must not turn the extraction into a program that passes by accident.
  expect(program).toContain("docs-only");
  const run = spawnSync("jq", ["-e", program], { input: JSON.stringify(needs) });
  return run.status === 0;
};
const codeNeeds = (docs: string | undefined, over: Record<string, string> = {}, standalone = "false") => {
  const result = (id: string, base: string) => ({ result: over[id] ?? base });
  const docsSide = docs === "true";
  return {
    changes: {
      result: over.changes ?? "success",
      outputs: docs === undefined ? { standalone } : { "docs-only": docs, standalone },
    },
    "fast-checks": result("fast-checks", "success"),
    tests: result("tests", docsSide ? "skipped" : "success"),
    swift: result("swift", docsSide ? "skipped" : "success"),
    "whatsapp-native-loop": result("whatsapp-native-loop", docsSide ? "skipped" : "success"),
    console: result("console", docsSide ? "skipped" : "success"),
    "console-cloud": result("console-cloud", docsSide ? "skipped" : "success"),
    "docs-tests": result("docs-tests", docsSide ? "success" : "skipped"),
    "standalone-e2e": result("standalone-e2e", standalone === "true" ? "success" : "skipped"),
  };
};

it("Quality Gate verdict: a code pull request needs every test job; a documentation one needs `docs-tests`", () => {
  expect(gateVerdict(codeNeeds("false"))).toBe(true);
  expect(gateVerdict(codeNeeds("true"))).toBe(true);
  // The old protection stays: skipping a test job on a code run, or failing one, is not a pass.
  for (const id of ["tests", "swift", "whatsapp-native-loop", "console", "console-cloud", "fast-checks"]) {
    expect(gateVerdict(codeNeeds("false", { [id]: "skipped" })), `${id} skipped`).toBe(false);
    expect(gateVerdict(codeNeeds("false", { [id]: "failure" })), `${id} failure`).toBe(false);
    expect(gateVerdict(codeNeeds("false", { [id]: "cancelled" })), `${id} cancelled`).toBe(false);
  }
  // Doubt means the code side: no `docs-only` output, or one that is not exactly "true", cannot skip the tests.
  expect(gateVerdict(codeNeeds(undefined, { tests: "skipped" }))).toBe(false);
  expect(gateVerdict(codeNeeds("maybe", { tests: "skipped" }))).toBe(false);
  expect(gateVerdict(codeNeeds("", { swift: "skipped" }))).toBe(false);
  // A failed `changes` job never passes, with either value.
  expect(gateVerdict(codeNeeds("false", { changes: "failure" }))).toBe(false);
  expect(gateVerdict(codeNeeds("true", { changes: "failure" }))).toBe(false);
  // Documentation side: `docs-tests` must have run and passed, and the full tests must NOT have run.
  expect(gateVerdict(codeNeeds("true", { "docs-tests": "skipped" }))).toBe(false);
  expect(gateVerdict(codeNeeds("true", { "docs-tests": "failure" }))).toBe(false);
  expect(gateVerdict(codeNeeds("true", { tests: "success" }))).toBe(false);
  expect(gateVerdict(codeNeeds("true", { console: "success" }))).toBe(false);
  expect(gateVerdict(codeNeeds("true", { "console-cloud": "success" }))).toBe(false);
  // The fixture is the gate's full set of jobs: one missing (the gate's `length` check) is not a pass.
  const { "console-cloud": _cloud, ...withoutCloud } = codeNeeds("false");
  expect(gateVerdict(withoutCloud)).toBe(false);
  // The code side never passes with `docs-tests` as the only job that ran.
  expect(gateVerdict(codeNeeds("false", { "docs-tests": "success" }))).toBe(false);
});

it("the standalone path rule matches what the end-to-end run depends on, and nothing else", () => {
  const changes = workflow.jobs.changes!.steps!.find((step) => step.run?.includes("standalone="))!.run!;
  const source = changes.match(/standalone='([^']+)'/)![1]!;
  const rule = new RegExp(source);
  for (const file of [
    "apps/console/deploy/standalone/install.sh",
    "apps/console/deploy/standalone/prepare.py",
    "apps/console/workers/pages/selfhost/capture-server.ts",
    "apps/console/workers/pages/Dockerfile",
    "apps/console/Dockerfile.selfhost",
    "apps/console/package.json",
    "apps/console/bun.lock",
    "apps/console/drizzle/0080_example.sql",
    "apps/console/scripts/bootstrap-single-tenant.ts",
    "apps/console/src/server/console/pages/captures.ts",
    "apps/console/src/app/api/cli/projects/[projectRef]/pages/captures/route.ts",
    "apps/console/src/app/api/cli/auth/device/route.ts",
    "src/cli/commands/pages.ts",
    "src/cli/commands/cloud-auth.ts",
    "src/cli/commands/projects.ts",
    "src/cloud-projects/client.ts",
    "apps/console/src/server/console/pages.ts",
    "src/pages/client.ts",
    "src/cloud-auth/client.ts",
    "src/artifacts/publish-client.ts",
    ".github/workflows/standalone-e2e.yml",
  ]) {
    expect(rule.test(file), file).toBe(true);
  }
  for (const file of [
    "apps/console/README.md.bak/x",
    "apps/console/src/server/console/bases/rows.ts",
    "apps/console/src/app/api/cli/projects/[projectRef]/bases/route.ts",
    "apps/console/Dockerfile.selfhost.old",
    "apps/console/package.json.orig",
    "apps/console/scripts/other.ts",
    "src/cli/commands/pages-extra.ts",
    "src/cli/commands/sessions.ts",
    "apps/console/src/server/console/pages-extra.ts",
    "src/artifacts/store.ts",
    "packages/ravi-os-sdk/index.ts",
    "docs/standalone.md",
  ]) {
    expect(rule.test(file), file).toBe(false);
  }
});

it("Quality Gate verdict: the standalone end-to-end run is required exactly when the change touches what it depends on", () => {
  expect(gateVerdict(codeNeeds("false", {}, "true"))).toBe(true);
  expect(gateVerdict(codeNeeds("false", {}, "false"))).toBe(true);
  for (const outcome of ["skipped", "failure", "cancelled"]) {
    expect(gateVerdict(codeNeeds("false", { "standalone-e2e": outcome }, "true")), outcome).toBe(false);
  }
  // Only "true" asks for it (a run with any doubt writes "true"); otherwise it must have been skipped, not passed.
  expect(gateVerdict(codeNeeds("false", { "standalone-e2e": "success" }, "false"))).toBe(false);
  expect(gateVerdict(codeNeeds("false", { "standalone-e2e": "skipped" }, "maybe"))).toBe(true);
});

// The fast path of a documentation-only pull request skips the test shards, so every test that READS one of the
// markdown files it may change must run in `test:docs`. This ratchet finds the candidate readers by text: a test
// file that reads files (`readFileSync`, `readFile`, `Bun.file`, `readdir`, `existsSync`), resolves from the repository
// (`import.meta.dir`/`url`, `repoRoot`, `REPO`, `process.cwd()`) and names an allowed path (`docs/`, `.mdx`,
// `.ravi/specs`, `SKILL.md`, `/skills`, `README.md`, `AGENTS.md`, `CLAUDE.md`). A candidate must be selected by
// `test:docs` or be listed below WITH the reason it does not read an allowed file. A new reader that is in neither fails.
const NOT_DOC_READERS: Record<string, string> = {
  "src/ci/quality-gate-shards.test.ts": "reads ci.yml and package.json, and names the allowed paths only as test data",
  "src/runtime/session-trace.test.ts": "writes its own AGENTS.md fixtures into a temporary directory",
  "src/cli/commands/github-release-matrix.test.ts":
    "builds release fixtures in a temporary directory (a README.md it writes itself) and reads bin/ravi; no repository documentation",
  "src/sdk/client-codegen/committed-artifacts-merge.test.ts": "reads the generated SDK and openapi files, not markdown",
  "src/ci/pre-push.test.ts":
    "reads workflow files and runs the hook against disposable repositories with a docs/readme.md it writes itself; no repository documentation",
  "src/cli/commands/update.test.ts":
    "names docs/start/install only inside the expected warning text and reads its own temporary checkouts and package.json fixtures; no repository documentation",
};
const docsScriptSelects = (file: string) => {
  const script = pkg.scripts["test:docs"]!;
  const tokens = script
    .split(/\s+/)
    .map((token) => token.replace(/;+$/, ""))
    .filter((token) => token.startsWith("src/") || token.startsWith("scripts/"));
  return tokens.some((token) => (token.endsWith("/") ? file.startsWith(token) : token === file));
};
const listTests = (dir: string): string[] =>
  readdirSync(resolve(root, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (name === "node_modules" || name.startsWith(".")) return [];
    const stat = statSync(resolve(root, rel));
    if (stat.isDirectory()) return listTests(rel);
    return /\.test\.ts$/.test(name) ? [rel] : [];
  });
const READS_FILES = /readFileSync|readFile\(|Bun\.file|readdirSync|readdir\(|existsSync/;
const FROM_THE_REPO = /import\.meta\.(dir|url)|__dirname|process\.cwd\(\)|repoRoot|REPO_ROOT|\bREPO\b/;
const NAMES_AN_ALLOWED_PATH =
  /docs\/|\.mdx\b|\.ravi\/specs|SKILL\.md|\/skills\b|README\.md|AGENTS\.md|CLAUDE\.md|CONTRIBUTING\.md/;
it("every test that reads an allowed documentation file runs in `test:docs` (or says why it does not)", () => {
  const candidates = [...listTests("src"), ...listTests("scripts")].filter((file) => {
    const text = readFileSync(resolve(root, file), "utf8");
    return READS_FILES.test(text) && FROM_THE_REPO.test(text) && NAMES_AN_ALLOWED_PATH.test(text);
  });
  expect(candidates.length).toBeGreaterThan(5);
  const missing = candidates.filter((file) => !docsScriptSelects(file) && !(file in NOT_DOC_READERS));
  expect(missing, `a documentation-only pull request skips the shards: add these tests to test:docs`).toEqual([]);
  // An exemption that no longer matches is stale.
  for (const file of Object.keys(NOT_DOC_READERS)) expect(candidates, file).toContain(file);
});

// The path rule of `changes` lives in `.github/docs-only-paths.regex` (the workflow script and `isDocsFastPathDiff` read
// the same file): documentation only means EVERY changed file is markdown in an allowed place.
it("`changes` calls a pull request documentation only just for markdown docs, specs and skills", () => {
  const docsOnly = (files: string[]) => isDocsFastPathDiff(files);
  expect(docsOnly(["README.md", "docs/guide/a.md", "docs/x.mdx", "design/notes.md"])).toBe(true);
  expect(docsOnly([".ravi/specs/quality/ci-gates/SPEC.md"])).toBe(true);
  expect(docsOnly(["src/plugins/internal/ravi-system/skills/solucoes/SKILL.md"])).toBe(true);
  expect(docsOnly(["src/plugins/internal/ravi-dev/skills/x/references/cli.md"])).toBe(true);
  expect(docsOnly([])).toBe(false);
  // One file outside the list makes the whole pull request a code one.
  for (const code of [
    "src/foo.ts",
    "package.json",
    "bun.lock",
    "docs/openapi.json",
    "openapi.json",
    ".github/workflows/ci.yml",
    ".github/docs-only-paths.regex",
    ".githooks/pre-commit",
    "scripts/x.ts",
    "src/plugins/internal/ravi-system/skills/solucoes/script.ts",
    "src/runtime/notes.md",
    "src/foo/README.md",
    "packages/ravi-os-sdk/README.md",
    "docs/a.md.ts",
    "sidecars/whatsapp/README.md",
  ]) {
    expect(docsOnly(["README.md", code]), code).toBe(false);
    expect(docsOnly([code]), code).toBe(false);
  }
});

// The real `changes` script, run on a throwaway repository whose HEAD is a merge commit like the one a pull request
// run checks out (first parent = the base). A rename of code into `docs/` is the case a plain `--name-only` hides.
const runChanges = (script: string, edit: (repo: string) => void, baseRegex?: string | null) => {
  const repo = mkdtempSync(resolve(tmpdir(), "ravi-changes-"));
  try {
    const git = (...args: string[]) => {
      const run = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
      return run.stdout;
    };
    git("init", "-q", "-b", "base");
    git("config", "user.email", "ci@example.test");
    git("config", "user.name", "ci");
    mkdirSync(resolve(repo, "src"), { recursive: true });
    mkdirSync(resolve(repo, "docs"), { recursive: true });
    mkdirSync(resolve(repo, ".github"), { recursive: true });
    // The base of the pull request carries the rule (null: a base from before the rule existed).
    if (baseRegex === null) rmSync(resolve(repo, ".github"), { recursive: true, force: true });
    else if (baseRegex === undefined)
      copyFileSync(resolve(root, ".github/docs-only-paths.regex"), resolve(repo, ".github/docs-only-paths.regex"));
    else writeFileSync(resolve(repo, ".github/docs-only-paths.regex"), baseRegex);
    writeFileSync(
      resolve(repo, "src/feature.test.ts"),
      "export const feature = 'a long enough body to be a rename'\n".repeat(20),
    );
    writeFileSync(resolve(repo, "README.md"), "# readme\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "pr");
    edit(repo);
    git("add", "-A");
    git("commit", "-q", "-m", "change");
    git("checkout", "-q", "base");
    git("merge", "-q", "--no-ff", "-m", "merge", "pr");
    const out = resolve(repo, "gh-output");
    writeFileSync(out, "");
    const run = spawnSync("bash", ["-c", script], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, EVENT: "pull_request", GITHUB_OUTPUT: out },
    });
    expect(run.status, run.stderr).toBe(0);
    return Object.fromEntries(
      readFileSync(out, "utf8")
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    ) as Record<string, string>;
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
};
it("`changes` run for real: a rename of code into docs/ is not documentation only, and a markdown edit is", () => {
  const script = (workflow.jobs.changes!.steps!.find((step) => step.id === "paths") as { run: string }).run;
  const renameCode = (repo: string) => {
    spawnSync("git", ["mv", "src/feature.test.ts", "docs/feature.md"], { cwd: repo });
  };
  const editMarkdown = (repo: string) => writeFileSync(resolve(repo, "README.md"), "# readme\n\nmore\n");
  expect(runChanges(script, renameCode)["docs-only"]).toBe("false");
  expect(runChanges(script, editMarkdown)["docs-only"]).toBe("true");
  // The mutant: without `--no-renames` the rename shows only its destination and the pull request looks like documentation.
  const mutant = script.replace("--no-renames ", "");
  expect(mutant).not.toBe(script);
  expect(runChanges(mutant, renameCode)["docs-only"]).toBe("true");
});

it("`changes` reads the rule from the BASE: a pull request cannot widen its own, nor edit CI and be documentation only", () => {
  const script = (workflow.jobs.changes!.steps!.find((step) => step.id === "paths") as { run: string }).run;
  // The pull request rewrites the rule to allow everything and changes code: the base's rule still applies.
  const widenRule = (repo: string) => {
    writeFileSync(resolve(repo, ".github/docs-only-paths.regex"), ".*\n^$\n");
    writeFileSync(resolve(repo, "src/x.ts"), "export const x = 1;\n");
  };
  expect(runChanges(script, widenRule)["docs-only"]).toBe("false");
  // The same with the rule read from the pull request's own tree (the mutant): the widened rule passes.
  const fromThePullRequest = script.replace(
    "git show HEAD^1:.github/docs-only-paths.regex",
    "cat .github/docs-only-paths.regex",
  );
  expect(fromThePullRequest).not.toBe(script);
  expect(runChanges(fromThePullRequest, widenRule)["docs-only"]).toBe("true");
  // A base from before the rule existed has no fast path.
  const editMarkdown = (repo: string) => writeFileSync(resolve(repo, "README.md"), "# readme\n\nmore\n");
  expect(runChanges(script, editMarkdown, null)["docs-only"]).toBe("false");
  // CI, the lockfile, scripts and `src/ci/` are never documentation, whatever the first line allows.
  const allowEverything = ".*\n^(\\.github/|package\\.json$|bun\\.lock|scripts/|src/ci/)\n";
  const editWorkflow = (repo: string) => {
    mkdirSync(resolve(repo, ".github/workflows"), { recursive: true });
    writeFileSync(resolve(repo, ".github/workflows/ci.yml"), "name: CI\n");
  };
  expect(runChanges(script, editWorkflow, allowEverything)["docs-only"]).toBe("false");
  // A markdown file that is a symlink (to code, or out of the repository) is never documentation.
  const addSymlink = (repo: string) => symlinkSync("../src/feature.test.ts", resolve(repo, "docs/link.md"));
  expect(runChanges(script, addSymlink)["docs-only"]).toBe("false");
  const noSymlinkCheck = script.replace(/if git diff --raw[^\n]*\n/, "symlink=false\n");
  expect(noSymlinkCheck).not.toBe(script);
  expect(runChanges(noSymlinkCheck, addSymlink)["docs-only"]).toBe("true");
});

it("a pull request that changes the workflow itself, or has no diff, is never documentation only", () => {
  const paths = workflow.jobs.changes!.steps!.find((step) => step.id === "paths") as { run: string };
  // A rename counts by its old path too: code moved to a `docs/...md` path must not look like documentation only.
  expect(paths.run).toContain("git diff --name-only --no-renames HEAD^1 HEAD");
  // `all()` (a push, a manual run, no diff, an error) turns docs-only off.
  expect(paths.run).toContain('echo "docs-only=false"');
  expect(paths.run).toContain('if [ "$EVENT" != "pull_request" ]; then all; exit 0; fi');
});

it("protected order suites are reached by a required CI shard with state isolation", () => {
  expect(pkg.scripts["test:shard-1"]!.split(" && ")).toContain("bun run test:omie-orders");
  expect(pkg.scripts["test:omie-orders"]).toBe(
    "python3 scripts/supervise-tests.py bun test --preload ./src/test/isolated-runtime-preload.ts src/apps/omie-orders/",
  );
});

it("the migration safety suites are reached by a required CI shard with state isolation", () => {
  // They never ran in CI before: no script selected `src/distribution/`, so a regression in the first migration, the
  // cutover journal or the fixture isolation could merge unnoticed.
  expect(pkg.scripts["test:shard-5"]!.split(" && ")).toContain("bun run test:distribution");
  expect(pkg.scripts["test:distribution"]).toBe(
    "python3 scripts/supervise-tests.py bun test --preload ./src/distribution/isolated-fixtures-preload.ts src/distribution/ src/cli/entry-guard.test.ts scripts/bootstrap-env.test.ts",
  );
  // The fixtures refuse a process that is not isolated; the preload is what isolates it, so it must stay in the command.
  expect(readFileSync(resolve(root, "src/distribution/isolated-fixtures-preload.ts"), "utf8")).toContain(
    "ravi-dist-fixtures.",
  );
});
