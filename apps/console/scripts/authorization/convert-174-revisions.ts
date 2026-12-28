// Converts the authorization policy revisions of #174 (`authorization_policy_revisions`, policy v2 documents) for
// migration 0074, which refuses to run while any revision exists. Read only: it never writes to the database.
//
// None of those revisions ever decided anything (their head mode was `off`; shadow mode was never merged), so the
// conversion must not change anyone's access:
//
// - every revision is archived as is (JSON file), drafts included, so nothing is lost when the store is dropped;
// - the custom roles of each organization's active (or else latest published) revision become rows of
//   `organization_roles` with nobody assigned: a SQL file to run after 0074;
// - default-role bindings that differ from the defaults and per-person assignments would change access, so they are
//   listed in a report for a person to decide, never applied.
//
// Usage: DATABASE_URL=<unpooled url> bun scripts/authorization/convert-174-revisions.ts <output-dir>
// Then, with the owner's OK: keep the archive, delete the revisions and heads, deploy 0074, review and run the SQL.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { ALL_ACTIONS, isProjectAction } from "../../src/server/console/authorization/catalog";

export type RevisionRow = {
  organizationId: string;
  organizationSlug: string;
  revision: number;
  status: "draft" | "published";
  document: unknown;
  publishedAt: string | null;
  active: boolean;
};

type RoleV2 = { label: string; description?: string; system?: boolean; actions: string[] };
type AssignmentV2 = { role: string; scope: "organization" | { projects: string[] } };
type DocumentV2 = {
  roles?: Record<string, RoleV2>;
  organizationRoleBindings?: Record<string, string[]>;
  projectRoleBindings?: Record<string, string[]>;
  assignments?: Record<string, AssignmentV2[]>;
};

export type ConversionPlan = {
  organizationId: string;
  organizationSlug: string;
  revision: number;
  /** Custom roles to create as rows, nobody assigned. */
  roles: Array<{ scope: "organization" | "project"; key: string; label: string; description: string; actions: string[] }>;
  /** What a person has to decide; never applied by the conversion. */
  decisions: string[];
};

const KNOWN = new Set<string>(ALL_ACTIONS);
const DEFAULT_ROLE_IDS = new Set(["org.owner", "org.admin", "org.developer", "org.viewer", "org.billing", "project.project_admin", "project.developer", "project.viewer"]);

/** The revision to convert per organization: the active one, else the latest published. Drafts are archived only. */
export function pickRevisions(rows: readonly RevisionRow[]): RevisionRow[] {
  const byOrg = new Map<string, RevisionRow>();
  for (const row of rows) {
    if (row.status !== "published") continue;
    const current = byOrg.get(row.organizationId);
    if (!current || (row.active && !current.active) || (row.active === current.active && row.revision > current.revision)) {
      byOrg.set(row.organizationId, row);
    }
  }
  return [...byOrg.values()].sort((a, b) => a.organizationSlug.localeCompare(b.organizationSlug));
}

/** A row key from a v2 role id (`org.support` -> `support`), within `organization_roles_key_check`. */
export function rowKey(id: string): string {
  const bare = id.replace(/^(org|project)\./, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "");
  return (bare || "role").slice(0, 40);
}

export function planRevision(row: RevisionRow): ConversionPlan {
  const doc = (row.document ?? {}) as DocumentV2;
  const plan: ConversionPlan = { organizationId: row.organizationId, organizationSlug: row.organizationSlug, revision: row.revision, roles: [], decisions: [] };
  const usedOnProjects = new Set<string>([
    ...Object.values(doc.projectRoleBindings ?? {}).flat(),
    ...Object.values(doc.assignments ?? {}).flat().filter((a) => a.scope !== "organization").map((a) => a.role),
  ]);
  const taken = new Set<string>();
  for (const [id, role] of Object.entries(doc.roles ?? {})) {
    if (DEFAULT_ROLE_IDS.has(id)) continue;
    const actions = role.actions.filter((action) => KNOWN.has(action)).sort();
    const unknown = role.actions.filter((action) => !KNOWN.has(action));
    if (unknown.length) plan.decisions.push(`Role ${id} names actions no longer in the catalog, dropped: ${unknown.join(", ")}.`);
    const projectOnly = usedOnProjects.has(id) && actions.every((action) => isProjectAction(action));
    const scope = projectOnly ? "project" : "organization";
    let key = rowKey(id);
    for (let n = 2; taken.has(`${scope}:${key}`) || ["owner", "admin", "developer", "viewer", "billing", "project_admin"].includes(key); n++) {
      key = `${rowKey(id).slice(0, 36)}-${n}`;
    }
    taken.add(`${scope}:${key}`);
    plan.roles.push({ scope, key, label: role.label, description: role.description ?? "", actions });
    if (usedOnProjects.has(id) && !projectOnly) {
      plan.decisions.push(`Role ${id} was held on projects but holds organization actions; created as an organization role (${key}).`);
    }
  }
  for (const [orgRole, ids] of Object.entries(doc.organizationRoleBindings ?? {})) {
    const expected = [`org.${orgRole}`];
    if (ids.length !== 1 || ids[0] !== expected[0]) {
      plan.decisions.push(`Organization role ${orgRole} was bound to ${ids.join(" + ") || "nothing"} instead of ${expected[0]}: decide whether to edit the default ${orgRole} role.`);
    }
  }
  for (const [projectRole, ids] of Object.entries(doc.projectRoleBindings ?? {})) {
    const expected = `project.${projectRole}`;
    if (ids.length !== 1 || ids[0] !== expected) {
      plan.decisions.push(`Project role ${projectRole} was bound to ${ids.join(" + ") || "nothing"} instead of ${expected}: decide whether to edit the default project ${projectRole} role.`);
    }
  }
  for (const [userId, assignments] of Object.entries(doc.assignments ?? {})) {
    for (const assignment of assignments) {
      const where = assignment.scope === "organization" ? "the whole organization" : `projects ${assignment.scope.projects.join(", ")}`;
      plan.decisions.push(`User ${userId} was given ${assignment.role} on ${where}: decide whether to change their membership role.`);
    }
  }
  return plan;
}

const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
/** Text for a `--` comment: a line break would end the comment and turn the rest into SQL. */
const commentText = (value: string) => value.replace(/[\r\n]+/g, " ");

/** SQL to run after 0074 (one transaction): creates the custom roles, nobody assigned. Idempotent per key. */
export function plansToSql(plans: readonly ConversionPlan[]): string {
  const lines = [
    "-- Custom roles from the #174 policy revisions, nobody assigned. Run after migration 0074, after review.",
    "-- Each INSERT returns the role it created. An INSERT that returns no row skipped it: the organization already has",
    "-- a role with that scope and key (made after 0074), so check that role by hand.",
    "BEGIN;",
  ];
  for (const plan of plans) {
    lines.push(`-- ${commentText(plan.organizationSlug)} (revision ${plan.revision})`);
    for (const role of plan.roles) {
      const actions = `ARRAY[${role.actions.map(quote).join(", ")}]::text[]`;
      lines.push(
        `INSERT INTO "organization_roles" ("organization_id", "scope", "key", "label", "description", "actions", "system") VALUES (${quote(plan.organizationId)}, ${quote(role.scope)}, ${quote(role.key)}, ${quote(role.label)}, ${quote(role.description)}, ${actions}, false) ON CONFLICT ("organization_id", "scope", "key") DO NOTHING RETURNING "organization_id", "scope", "key";`,
      );
    }
  }
  lines.push("COMMIT;", "");
  return lines.join("\n");
}

export function plansToReport(rows: readonly RevisionRow[], plans: readonly ConversionPlan[]): string {
  const out = ["# #174 policy revisions: conversion report", "", `Revisions found: ${rows.length} (${rows.filter((r) => r.status === "published").length} published, ${rows.filter((r) => r.status === "draft").length} drafts). All archived in revisions.json.`, ""];
  for (const plan of plans) {
    out.push(`## ${plan.organizationSlug} (revision ${plan.revision})`, "");
    out.push(plan.roles.length ? `Custom roles to create (nobody assigned): ${plan.roles.map((r) => `${r.scope}:${r.key} (${r.actions.length} actions)`).join(", ")}. A role whose key already exists in the organization when the SQL runs is skipped: its INSERT returns no row.` : "No custom roles.", "");
    out.push(plan.decisions.length ? "To decide (not applied):" : "Nothing to decide.");
    for (const decision of plan.decisions) out.push(`- ${decision}`);
    out.push("");
  }
  return out.join("\n");
}

async function main() {
  const outDir = process.argv[2];
  if (!outDir) throw new Error("Usage: DATABASE_URL=<unpooled url> bun scripts/authorization/convert-174-revisions.ts <output-dir>");
  const { default: postgres } = await import("postgres");
  const sql = postgres(process.env.DATABASE_URL ?? "", { max: 1, onnotice: () => {} });
  try {
    // A read-only transaction: the script can never write, whatever connection the pool hands out. Use the unpooled
    // database URL.
    const rows = await sql.begin("read only", (tx) => tx<RevisionRow[]>`
      select r.organization_id as "organizationId", o.slug as "organizationSlug", r.revision, r.status, r.document,
             r.published_at as "publishedAt", (h.active_revision = r.revision) as "active"
      from authorization_policy_revisions r
      join organizations o on o.id = r.organization_id
      left join authorization_policy_heads h on h.organization_id = r.organization_id
      order by o.slug, r.revision`);
    const plans = pickRevisions(rows.map((row) => ({ ...row, active: Boolean(row.active) }))).map(planRevision);
    // The policy documents name people (user ids, per-person assignments): owner-only files.
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(outDir, "revisions.json"), JSON.stringify(rows, null, 2), { mode: 0o600 });
    writeFileSync(path.join(outDir, "custom-roles.after-0074.sql"), plansToSql(plans), { mode: 0o600 });
    writeFileSync(path.join(outDir, "report.md"), plansToReport(rows, plans), { mode: 0o600 });
    console.log(`archived ${rows.length} revision(s); ${plans.length} organization(s) planned; files in ${outDir}`);
  } finally {
    await sql.end();
  }
}

if (import.meta.main) await main();
