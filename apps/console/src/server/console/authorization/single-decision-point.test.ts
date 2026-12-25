// Guard: server code asks the role (a row of `organization_roles`) whether it holds an action, never compares role
// names. It scans server modules and API routes for literal role lists and role comparisons. A new one fails here:
// add the action to the catalog and ask `roleAllows`/`projectActionAllowed`, or, when the comparison is not a
// decision about the caller (a WorkOS slug, a view policy's `minRole`), list it below with the reason.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../../../..");
const SCANNED = ["src/server", "src/app/api", "src/lib"];

const ROLE = "(?:owner|admin|developer|viewer|billing|project_admin)";
const QUOTE = `["'\`]`;
const PATTERNS: RegExp[] = [
  // new Set(["owner", ...]) / ["owner", "admin"].includes(...), any quote style
  new RegExp(`(?:new Set(?:<[^>]*>)?\\(\\s*|\\[\\s*)${QUOTE}${ROLE}${QUOTE}\\s*,\\s*${QUOTE}${ROLE}${QUOTE}`),
  // role === "owner", role !== 'admin', .role === "developer"
  new RegExp(`[rR]ole\\s*[!=]==\\s*${QUOTE}${ROLE}${QUOTE}`),
  // entry.requiredRoles.includes(membership.role): a role list held in a variable.
  /\.includes\(\s*[\w$?.]*\brole\s*\)/,
];

/** Comparisons that are not a decision about the caller, with the reason. */
const ALLOWED: Array<{ file: string; contains: string; reason: string }> = [
  { file: "src/server/console/workos-role.ts", contains: "", reason: "WorkOS claim parsing into the key of a default role" },
  { file: "src/lib/auth/oidc-bootstrap.ts", contains: "", reason: "bootstrap manifest schema; requires an owner to exist" },
  { file: "src/server/console/metrics/sync.ts", contains: "", reason: "view principal minRole data, decided by Bases view admission" },
  { file: "src/server/console/bases/", contains: "", reason: "view principals (minRole) are view policy, admitted by the matching project action" },
];

function walk(dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !/test-helpers?\.ts$/.test(name)) out.push(full);
  }
}

function findViolations() {
  const files: string[] = [];
  for (const dir of SCANNED) walk(path.join(ROOT, dir), files);
  const violations: string[] = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      if (!PATTERNS.some((pattern) => pattern.test(line))) return;
      const allowed = ALLOWED.some((entry) => rel.startsWith(entry.file) && line.includes(entry.contains));
      if (!allowed) violations.push(`${rel}:${index + 1}: ${line.trim()}`);
    });
  }
  return violations;
}

describe("single decision point", () => {
  test("no role-name decisions outside the authorization catalog", () => {
    expect(findViolations()).toEqual([]);
  });
});
