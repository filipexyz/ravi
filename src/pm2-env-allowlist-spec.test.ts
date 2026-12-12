import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { PM2_ENV_ALLOWED_NAMES, PM2_ENV_ALLOWED_PREFIXES } from "./pm2-env-allowlist.js";

// Separate from src/pm2-env-allowlist.test.ts so a documentation-only pull request (which runs `test:docs`, not the
// shards) still checks the SPEC against the list.
it("every name in the list has its line in the SPEC, and no other", () => {
  const spec = readFileSync(new URL("../.ravi/specs/daemon/pm2-env/SPEC.md", import.meta.url), "utf8");
  const section = spec.split("## Allowed names")[1]?.split("\n## ")[0] ?? "";
  const listed = [...section.matchAll(/^- `([^`]+)` — /gm)].map((match) => match[1]);
  expect(new Set(listed).size).toBe(listed.length);
  expect([...listed].sort()).toEqual([...PM2_ENV_ALLOWED_NAMES].sort());
  expect(PM2_ENV_ALLOWED_PREFIXES).toEqual(["LC_"]);
  expect(section).toContain("Prefix: `LC_`");
});

it("the RUNBOOK check keeps the same allowed names as the code", () => {
  const runbook = readFileSync(new URL("../.ravi/specs/daemon/pm2-env/RUNBOOK.md", import.meta.url), "utf8");
  const block = /ALLOWED = \{([^}]*)\}/.exec(runbook)?.[1] ?? "";
  const listed = [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  expect(new Set(listed).size).toBe(listed.length);
  expect([...listed].sort()).toEqual([...PM2_ENV_ALLOWED_NAMES].sort());
  expect(runbook).toContain('name.startswith("LC_")');
});
