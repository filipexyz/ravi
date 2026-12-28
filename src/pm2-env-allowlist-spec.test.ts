import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { PM2_DAEMON_CA_PATH, PM2_ENV_ALLOWED_NAMES, PM2_ENV_ALLOWED_PREFIXES } from "./pm2-env-allowlist.js";

// Separate from src/pm2-env-allowlist.test.ts so a documentation-only pull request (which runs `test:docs`, not the
// shards) still checks the SPEC against the list.
it("every name in the list has its line in the SPEC, and no other", () => {
  const spec = readFileSync(new URL("../.ravi/specs/daemon/pm2-env/SPEC.md", import.meta.url), "utf8");
  const section = spec.split("## Allowed names")[1]?.split("\n## ")[0] ?? "";
  const listed = [...section.matchAll(/^- `([^`]+)` — /gm)].map((match) => match[1]);
  expect(new Set(listed).size).toBe(listed.length);
  expect([...listed].sort()).toEqual([...PM2_ENV_ALLOWED_NAMES].sort());
  const installation = spec.split("## Installation-only daemon names")[1]?.split("\n## ")[0] ?? "";
  expect([...installation.matchAll(/^- `([^`]+)` — /gm)].map((match) => match[1])).toEqual([PM2_DAEMON_CA_PATH]);
  expect(PM2_DAEMON_CA_PATH).toBe("NODE_EXTRA_CA_CERTS");
  for (const name of [PM2_DAEMON_CA_PATH, "NODE_OPTIONS", "SSL_CERT_FILE", "NODE_TLS_REJECT_UNAUTHORIZED"]) {
    expect(listed).not.toContain(name);
  }
  expect(PM2_ENV_ALLOWED_PREFIXES).toEqual(["LC_"]);
  expect(section).toContain("Prefix: `LC_`");
});
