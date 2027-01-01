// The hosted Console (console.ravi.bot) is built by Vercel from this tree. The committed
// composition root is the open distribution, so the Vercel build must compose the cloud
// distribution itself; a build that skipped it would ship the open Console without billing.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkContract, loadManifests, readRepoFacts } from "./contract";
import { generatedFiles } from "./generate";

const root = join(import.meta.dir, "..", "..");
const vercel = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8")) as {
  buildCommand?: string;
  crons?: Array<{ path: string; schedule: string }>;
};
// The open job prunes the cloud modules first; the checks on the tree itself only hold where the
// cloud distribution is composed (the `console-cloud` CI job and the Vercel build).
const composedCloud = (() => {
  const manifests = loadManifests(root);
  return [...generatedFiles(manifests, "cloud")].every(([file, text]) => {
    const path = join(root, file);
    return existsSync(path) && readFileSync(path, "utf8") === text;
  });
})();
const scripts = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;

describe("Vercel builds the cloud distribution", () => {
  test("the build command composes the cloud distribution before migrating and building", () => {
    expect(vercel.buildCommand).toBe("bun run deploy:build:cloud");
    const cloud = scripts["deploy:build:cloud"];
    expect(cloud).toBe("bun scripts/modules/generate.ts --distribution cloud && bun run deploy:build");
    expect(scripts["deploy:build"]).toBe("bun scripts/migrate-with-lock.ts && bun run build");
  });

  test("the cloud composition root differs from the open one and carries the cloud modules", () => {
    const manifests = loadManifests(root);
    const cloudModules = manifests.filter((m) => m.distribution === "cloud").map((m) => m.id);
    expect(cloudModules.length).toBeGreaterThan(0);
    const [rootFile] = [...generatedFiles(manifests, "cloud").keys()].filter((f) => f.includes("installed.generated"));
    const cloudRoot = generatedFiles(manifests, "cloud").get(rootFile) ?? "";
    const openRoot = generatedFiles(manifests, "oss").get(rootFile) ?? "";
    expect(cloudRoot).not.toBe(openRoot);
    for (const id of cloudModules) expect(cloudRoot).toContain(id);
  });

  test.if(composedCloud)("every Vercel cron points at a route that exists", () => {
    expect((vercel.crons ?? []).length).toBeGreaterThan(0);
    for (const cron of vercel.crons ?? []) {
      expect(existsSync(join(root, "src", "app", cron.path, "route.ts"))).toBe(true);
    }
  });

  test.if(composedCloud)("the module contract accepts the crons of vercel.json", () => {
    const findings = checkContract(loadManifests(root), readRepoFacts(root));
    const cronFindings = findings.filter((f) => JSON.stringify(f).toLowerCase().includes("cron") || JSON.stringify(f).includes("vercel.json"));
    expect(cronFindings).toEqual([]);
  }, 120_000);
});
