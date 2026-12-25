import { describe, expect, test } from "bun:test";

import { pickRevisions, planRevision, plansToSql, rowKey, type RevisionRow } from "./convert-174-revisions";

const org = "11111111-1111-4111-8111-111111111111";
const row = (revision: number, status: "draft" | "published", active: boolean, document: unknown): RevisionRow => ({
  organizationId: org,
  organizationSlug: "acme",
  revision,
  status,
  document,
  publishedAt: status === "published" ? "2026-11-27T00:00:00Z" : null,
  active,
});

const doc = {
  roles: {
    "org.owner": { label: "Owner", system: true, actions: [] },
    "org.support": { label: "Support", description: "Reads projects", system: false, actions: ["project.read", "gone.action"] },
    "project.reviewer": { label: "Reviewer", system: false, actions: ["project.read"] },
  },
  organizationRoleBindings: { owner: ["org.owner"], developer: ["org.developer", "org.support"] },
  projectRoleBindings: { viewer: ["project.viewer"] },
  assignments: { "user-1": [{ role: "project.reviewer", scope: { projects: ["p-1"] } }] },
};

describe("converting #174 revisions", () => {
  test("picks the active revision, else the latest published; drafts are never converted", () => {
    expect(pickRevisions([row(1, "published", true, doc), row(2, "published", false, doc), row(3, "draft", false, doc)])[0]!.revision).toBe(1);
    expect(pickRevisions([row(1, "published", false, doc), row(2, "published", false, doc)])[0]!.revision).toBe(2);
    expect(pickRevisions([row(1, "draft", false, doc)])).toEqual([]);
  });

  test("custom roles become rows with nobody assigned; defaults are skipped; unknown actions dropped and reported", () => {
    const plan = planRevision(row(1, "published", true, doc));
    expect(plan.roles).toEqual([
      { scope: "organization", key: "support", label: "Support", description: "Reads projects", actions: ["project.read"] },
      { scope: "project", key: "reviewer", label: "Reviewer", description: "", actions: ["project.read"] },
    ]);
    expect(plan.decisions.some((d) => d.includes("gone.action"))).toBe(true);
  });

  test("bindings that differ from the defaults and per-person assignments are reported, never applied", () => {
    const plan = planRevision(row(1, "published", true, doc));
    expect(plan.decisions.some((d) => d.startsWith("Organization role developer was bound to org.developer + org.support"))).toBe(true);
    expect(plan.decisions.some((d) => d.startsWith("User user-1 was given project.reviewer on projects p-1"))).toBe(true);
    const sql = plansToSql([plan]);
    expect(sql).not.toMatch(/organization_memberships|project_memberships|UPDATE/i);
    expect(sql.match(/INSERT INTO "organization_roles"/g)?.length).toBe(2);
  });

  test("keys fit the row rule and never take a default key", () => {
    expect(rowKey("org.Support Team!")).toBe("support-team-");
    const clash = planRevision(row(1, "published", true, { roles: { "org.x-admin": { label: "A", actions: [] }, "org.Admin": { label: "B", actions: [] } } }));
    expect(clash.roles.map((r) => r.key)).toEqual(["x-admin", "admin-2"]);
  });

  test("a skipped insert is visible: every insert returns the row it created", () => {
    const sql = plansToSql([planRevision(row(1, "published", true, doc))]);
    expect(sql.match(/DO NOTHING RETURNING "organization_id", "scope", "key";/g)?.length).toBe(2);
  });

  test("a slug with a line break stays inside its comment", () => {
    const plan = { ...planRevision(row(1, "published", true, doc)), organizationSlug: "acme\nDROP TABLE organizations;" };
    expect(plansToSql([plan]).split("\n").some((line) => line.startsWith("DROP"))).toBe(false);
  });

  test("labels with quotes are escaped in the SQL", () => {
    const plan = planRevision(row(1, "published", true, { roles: { "org.o": { label: "O'Brien", actions: [] } } }));
    expect(plansToSql([plan])).toContain("'O''Brien'");
  });
});
