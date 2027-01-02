// The hosted Console (console.ravi.bot) is built by Vercel from this tree. The committed
// composition root is the open distribution, so the Vercel build must compose the cloud
// distribution itself; a build that skipped it would ship the open Console without billing.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPOSITION_ROOT, checkContract, loadManifests, readRepoFacts } from "./contract";
import { generatedFiles } from "./generate";
import { REQUIRED_CLOUD_MODULES, cloudCompositionProblems } from "./require-cloud";

const root = join(import.meta.dir, "..", "..");
const vercel = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8")) as {
  buildCommand?: string;
  ignoreCommand?: string;
  git?: { deploymentEnabled?: Record<string, boolean> };
  crons?: Array<{ path: string; schedule: string }>;
};
const scripts = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;

// The open job prunes the cloud modules first; the checks on the tree itself only hold where the
// cloud distribution is composed (the `console-cloud` CI job and the Vercel build).
const composedCloud = (() => {
  const manifests = loadManifests(root);
  return [...generatedFiles(manifests, "cloud")].every(([file, text]) => {
    const path = join(root, file);
    return existsSync(path) && readFileSync(path, "utf8") === text;
  });
})();

const cloudRootText = (): string => {
  const text = generatedFiles(loadManifests(root), "cloud").get(COMPOSITION_ROOT);
  if (text === undefined) throw new Error("no cloud composition root generated");
  return text;
};

describe("Vercel builds the cloud distribution", () => {
  test("the build composes cloud, then verifies it, then migrates and builds", () => {
    expect(vercel.buildCommand).toBe("bun run deploy:build:cloud");
    expect(scripts["deploy:build:cloud"]).toBe(
      "bun scripts/modules/generate.ts --distribution cloud && bun scripts/modules/require-cloud.ts && bun run deploy:build",
    );
    expect(scripts["deploy:build"]).toBe("bun scripts/migrate-with-lock.ts && bun run build");
  });

  test("only dev deploys, including against branch names with slashes", () => {
    const rules = vercel.git?.deploymentEnabled ?? {};
    expect(rules).toEqual({ "**": false, dev: true });
    // Vercel: keys are minimatch patterns, a branch no key matches is enabled, any true match wins.
    const enabled = (branch: string) => {
      const matches = Object.entries(rules).filter(([pattern]) => new Bun.Glob(pattern).match(branch));
      return matches.length === 0 || matches.some(([, on]) => on);
    };
    expect(enabled("dev")).toBe(true);
    for (const branch of ["main", "dev-fix", "DEV", "feat/x", "feat/console-vercel-cloud-build", "a/b/c", "release/dev"]) {
      expect(enabled(branch)).toBe(false);
    }
  });

  test("the ignore step skips every branch but dev and compares with the previous deployment", () => {
    expect(vercel.ignoreCommand).toBe("bash scripts/vercel-ignore.sh");
    const repo = mkdtempSync(join(tmpdir(), "vercel-ignore-"));
    try {
      const git = (...args: string[]) => {
        const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: repo });
        if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
        return r.stdout.toString().trim();
      };
      git("init", "-q");
      mkdirSync(join(repo, "apps", "console"), { recursive: true });
      mkdirSync(join(repo, "other"), { recursive: true });
      writeFileSync(join(repo, "apps", "console", "a.txt"), "1");
      writeFileSync(join(repo, "other", "b.txt"), "1");
      git("add", ".");
      git("commit", "-qm", "one");
      const first = git("rev-parse", "HEAD");
      writeFileSync(join(repo, "apps", "console", "a.txt"), "2");
      git("commit", "-qam", "console changes");
      const consoleChanged = git("rev-parse", "HEAD");
      writeFileSync(join(repo, "other", "b.txt"), "2");
      git("commit", "-qam", "outside only");
      const run = (env: Record<string, string>) =>
        Bun.spawnSync(["bash", join(root, "scripts", "vercel-ignore.sh")], {
          cwd: join(repo, "apps", "console"),
          env: { PATH: process.env.PATH ?? "", ...env },
        }).exitCode;
      const SKIP = 0;
      const BUILD = 1;
      expect(run({ VERCEL_GIT_COMMIT_REF: "feat/x", VERCEL_GIT_PREVIOUS_SHA: first })).toBe(SKIP);
      expect(run({ VERCEL_GIT_COMMIT_REF: "a/b/c" })).toBe(SKIP);
      expect(run({ VERCEL_GIT_COMMIT_REF: "dev" })).toBe(BUILD);
      expect(run({ VERCEL_GIT_COMMIT_REF: "dev", VERCEL_GIT_PREVIOUS_SHA: "0".repeat(40) })).toBe(BUILD);
      // Two commits since the last deployment, the last one outside apps/console: still builds.
      expect(run({ VERCEL_GIT_COMMIT_REF: "dev", VERCEL_GIT_PREVIOUS_SHA: first })).toBe(BUILD);
      expect(run({ VERCEL_GIT_COMMIT_REF: "dev", VERCEL_GIT_PREVIOUS_SHA: consoleChanged })).toBe(SKIP);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test.if(composedCloud || loadManifests(root).some((m) => m.distribution === "cloud"))(
    "the generated cloud root passes the guard",
    () => {
      expect(cloudCompositionProblems(cloudRootText())).toEqual([]);
    },
  );

  test("the guard refuses the open root, a missing cloud module and billing left unwired", () => {
    const open = generatedFiles(loadManifests(root), "oss").get(COMPOSITION_ROOT);
    if (open === undefined) throw new Error("no open composition root generated");
    expect(cloudCompositionProblems(open)).toContain("the composition root is not the cloud distribution");

    const sample = [
      'export const INSTALLED_DISTRIBUTION: "oss" | "cloud" = "cloud";',
      `export const INSTALLED_MODULES: readonly string[] = ${JSON.stringify(REQUIRED_CLOUD_MODULES)};`,
      '  "core/entitlements": billing_billingEntitlements,',
      '  "organization.created": [billing_openBillingAccount],',
    ].join("\n");
    expect(cloudCompositionProblems(sample)).toEqual([]);
    const withoutBilling = sample.replace('"billing",', "");
    expect(cloudCompositionProblems(withoutBilling)).toContain("cloud module billing is not installed");
    const unwired = sample.replace('  "core/entitlements": billing_billingEntitlements,\n', "");
    expect(cloudCompositionProblems(unwired)).toContain("billing does not provide core/entitlements");
    const noAccount = sample.replace("billing_openBillingAccount", "other_openAccount");
    expect(cloudCompositionProblems(noAccount)).toContain("billing does not consume organization.created");
  });

  test("the six crons are listed once each", () => {
    const crons = vercel.crons ?? [];
    expect(crons.length).toBe(6);
    const pairs = crons.map((c) => `${c.path} ${c.schedule}`);
    expect(new Set(pairs).size).toBe(pairs.length);
    expect(new Set(crons.map((c) => c.path)).size).toBe(crons.length);
  });

  test.if(composedCloud)("every Vercel cron points at a route that exists", () => {
    for (const cron of vercel.crons ?? []) {
      expect(existsSync(join(root, "src", "app", cron.path, "route.ts"))).toBe(true);
    }
  });

  test.if(composedCloud)(
    "the module contract accepts the crons of vercel.json",
    () => {
      const findings = checkContract(loadManifests(root), readRepoFacts(root));
      expect(findings.filter((f) => f.check === "jobs")).toEqual([]);
    },
    120_000,
  );
});
