import { expect, it } from "bun:test";
import { YAML } from "bun";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

type WorkflowJob = {
  name?: string;
  if?: string;
  needs?: string | string[];
  strategy?: { matrix?: { shard?: number[] } };
  steps?: Array<{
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

it("CI runs every shard exactly once", () => {
  const tests = workflow.jobs.tests!;
  expect(tests.strategy?.matrix?.shard).toEqual(shardScripts.map((_, i) => i + 1));
  // The unsharded job had full history; tests that read git tags need it too.
  const checkout = tests.steps!.find((step) => step.uses?.startsWith("actions/checkout@"));
  expect(checkout?.with?.["fetch-depth"]).toBe(0);
  const runs = tests.steps!.filter((step) => step.run?.includes("bun run test:shard"));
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

  const verdict = gate.steps!.find((step) => step.env?.NEEDS === "${{ toJSON(needs) }}");
  expect(verdict).toBeDefined();
  // The count is pinned so a dropped dependency cannot pass silently, and the program is a jq -e that must exit 0.
  expect(verdict!.run).toContain(`length == ${gated.length}`);
  expect(verdict!.run).toContain("jq -e");
});

// The Quality Gate verdict program, run for real over every combination of results: `docs-only` decides which side
// of `docs-tests` vs `tests`/`swift`/`whatsapp-native-loop` must have run and which must have been skipped. The code
// side (not documentation only) keeps the old rule: every gated test job must have succeeded.
const gateVerdict = (needs: Record<string, { result: string; outputs?: Record<string, string> }>) => {
  const verdict = workflow.jobs["quality-gate"]!.steps!.find((step) => step.env?.NEEDS === "${{ toJSON(needs) }}")!;
  const program = verdict.run!.match(/jq -e '([\s\S]*?)' > \/dev\/null/)![1]!;
  const run = spawnSync("jq", ["-e", program], { input: JSON.stringify(needs) });
  return run.status === 0;
};
const codeNeeds = (docs: string | undefined, over: Record<string, string> = {}) => {
  const result = (id: string, base: string) => ({ result: over[id] ?? base });
  const docsSide = docs === "true";
  return {
    changes: { result: over.changes ?? "success", outputs: docs === undefined ? {} : { "docs-only": docs } },
    "fast-checks": result("fast-checks", "success"),
    tests: result("tests", docsSide ? "skipped" : "success"),
    swift: result("swift", docsSide ? "skipped" : "success"),
    "whatsapp-native-loop": result("whatsapp-native-loop", docsSide ? "skipped" : "success"),
    "docs-tests": result("docs-tests", docsSide ? "success" : "skipped"),
  };
};

it("Quality Gate verdict: a code pull request needs every test job; a documentation one needs `docs-tests`", () => {
  expect(gateVerdict(codeNeeds("false"))).toBe(true);
  expect(gateVerdict(codeNeeds("true"))).toBe(true);
  // The old protection stays: skipping a test job on a code run, or failing one, is not a pass.
  for (const id of ["tests", "swift", "whatsapp-native-loop", "fast-checks"]) {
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
  // The code side never passes with `docs-tests` as the only job that ran.
  expect(gateVerdict(codeNeeds("false", { "docs-tests": "success" }))).toBe(false);
});

// The path rule of `changes`: documentation only means EVERY changed file is markdown in an allowed place.
const docsPattern = () => {
  const paths = workflow.jobs.changes!.steps!.find((step) => step.id === "paths") as unknown as { run: string };
  return new RegExp(paths.run.match(/docs='([^']+)'/)![1]!);
};
it("`changes` calls a pull request documentation only just for markdown docs, specs and skills", () => {
  const re = docsPattern();
  const docsOnly = (files: string[]) => files.every((file) => re.test(file));
  expect(docsOnly(["README.md", "docs/guide/a.md", "docs/x.mdx", "design/notes.md"])).toBe(true);
  expect(docsOnly([".ravi/specs/quality/ci-gates/SPEC.md"])).toBe(true);
  expect(docsOnly(["src/plugins/internal/ravi-system/skills/solucoes/SKILL.md"])).toBe(true);
  expect(docsOnly(["src/plugins/internal/ravi-dev/skills/x/references/cli.md"])).toBe(true);
  // One file outside the list makes the whole pull request a code one.
  for (const code of [
    "src/foo.ts",
    "package.json",
    "bun.lock",
    "docs/openapi.json",
    "openapi.json",
    ".github/workflows/ci.yml",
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

it("a pull request that changes the workflow itself, or has no diff, is never documentation only", () => {
  const paths = workflow.jobs.changes!.steps!.find((step) => step.id === "paths") as unknown as { run: string };
  // `all()` (a push, a manual run, no diff, an error) turns docs-only off.
  expect(paths.run).toContain('echo "docs-only=false"');
  expect(paths.run).toContain('if [ "$EVENT" != "pull_request" ]; then all; exit 0; fi');
});

it("protected order suites are reached by a required CI shard with state isolation", () => {
  expect(pkg.scripts["test:shard-1"]!.split(" && ")).toContain("bun run test:omie-orders");
  expect(pkg.scripts["test:omie-orders"]).toBe(
    "bun test --preload ./src/test/isolated-runtime-preload.ts src/apps/omie-orders/",
  );
});
