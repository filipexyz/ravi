// Cache-poisoning contract for every workflow: a job whose token can write
// (contents: write, id-token: write or write-all, also when inherited from the
// workflow-level permissions, or when no permissions are declared at all) must
// never RESTORE a cache. A cache entry of the run's ref scope can be written by
// untrusted code of another run on the same ref (for example the `build` job of
// release-signed.yml, which runs the released commit in a dispatch on main).
import { describe, expect, it } from "bun:test";
import { YAML } from "bun";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

type Step = { uses?: string; with?: Record<string, unknown> };
type Permissions = string | Record<string, string> | undefined;
type Job = { permissions?: Permissions; steps?: Step[]; uses?: string };
type Workflow = { permissions?: Permissions; jobs: Record<string, Job> };

const dir = resolve(import.meta.dir, "../../.github/workflows");
const files = readdirSync(dir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));

export function privileged(job: Job, workflow: Workflow): boolean {
  const perms = job.permissions ?? workflow.permissions;
  if (perms === undefined) return true; // the repository default may grant write
  if (typeof perms === "string") return perms !== "read-all";
  return perms.contents === "write" || perms["id-token"] === "write";
}

// Returns why a step restores a cache, or null when it provably does not.
export function cacheUse(step: Step): string | null {
  const uses = step.uses ?? "";
  const action = uses.split("@")[0];
  const w = step.with ?? {};
  if (/^actions\/cache(\/(restore|save))?$/.test(action)) return "actions/cache";
  if (action === "oven-sh/setup-bun") return w["no-cache"] === true ? null : "setup-bun without no-cache: true";
  if (action === "actions/setup-go") return w.cache === false ? null : "setup-go caches by default: cache: false";
  if (action === "actions/setup-node") {
    if (w["package-manager-cache"] !== false) return "setup-node without package-manager-cache: false";
    return w.cache === undefined || w.cache === "" ? null : "setup-node with cache";
  }
  if (/(^|\/)setup-[\w-]+$/.test(action)) {
    return w.cache === false || w.cache === ""
      ? null
      : `${action}: unknown setup action, declare cache: false explicitly`;
  }
  return null;
}

describe("no cache restore in jobs whose token can write", () => {
  it("every privileged job of every workflow restores no cache", () => {
    const violations: string[] = [];
    for (const file of files) {
      const wf = YAML.parse(readFileSync(join(dir, file), "utf8")) as Workflow;
      for (const [id, job] of Object.entries(wf.jobs ?? {})) {
        if (!privileged(job, wf)) continue;
        for (const step of job.steps ?? []) {
          const why = cacheUse(step);
          if (why) violations.push(`${file}#${id}: ${why}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("knows which jobs are privileged, including inherited and undeclared permissions", () => {
    const wf = (permissions?: Permissions): Workflow => ({ permissions, jobs: {} });
    expect(privileged({ permissions: { contents: "write" } }, wf({ contents: "read" }))).toBe(true);
    expect(privileged({ permissions: { "id-token": "write" } }, wf())).toBe(true);
    expect(privileged({}, wf({ contents: "write" }))).toBe(true);
    expect(privileged({}, wf("write-all"))).toBe(true);
    expect(privileged({}, wf())).toBe(true);
    expect(privileged({ permissions: { contents: "read" } }, wf({ contents: "write" }))).toBe(false);
    expect(privileged({}, wf("read-all"))).toBe(false);
    expect(privileged({ permissions: {} }, wf())).toBe(false);
  });

  it("recognises every cache restore form", () => {
    expect(cacheUse({ uses: "actions/cache@v4" })).toBe("actions/cache");
    expect(cacheUse({ uses: "actions/cache/restore@v4" })).toBe("actions/cache");
    expect(cacheUse({ uses: "oven-sh/setup-bun@v2" })).toContain("no-cache");
    expect(cacheUse({ uses: "oven-sh/setup-bun@v2", with: { "no-cache": true } })).toBeNull();
    expect(cacheUse({ uses: "actions/setup-go@v6" })).toContain("cache: false");
    expect(cacheUse({ uses: "actions/setup-go@v6", with: { cache: false } })).toBeNull();
    expect(cacheUse({ uses: "actions/setup-node@v6" })).toContain("package-manager-cache");
    expect(
      cacheUse({ uses: "actions/setup-node@v6", with: { "package-manager-cache": false, cache: "npm" } }),
    ).toContain("with cache");
    expect(cacheUse({ uses: "actions/setup-node@v6", with: { "package-manager-cache": false } })).toBeNull();
    expect(cacheUse({ uses: "actions/setup-python@v5" })).toContain("unknown setup action");
    expect(cacheUse({ uses: "actions/checkout@v5" })).toBeNull();
  });

  it("covers the privileged workflows of this repository", () => {
    const names = files.filter((file) => {
      const wf = YAML.parse(readFileSync(join(dir, file), "utf8")) as Workflow;
      return Object.values(wf.jobs ?? {}).some((job) => privileged(job, wf));
    });
    for (const f of ["release-signed.yml", "sdk-release.yml", "voice-release.yml"]) expect(names).toContain(f);
  });
});
