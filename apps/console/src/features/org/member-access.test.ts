import { describe, expect, test } from "bun:test";

import type { Member } from "@/features/console/types";

import {
  accessSummary,
  selectedProjectsBlocked,
  defaultWholeRole,
  reachesAllProjects,
  roleForAccess,
  SELECTED_PROJECTS_ROLE,
} from "./member-access";
import type { OrgRole } from "./role-queries";

const role = (key: string, actions: string[], extra: Partial<OrgRole> = {}): OrgRole => ({
  id: key,
  scope: "organization",
  key,
  label: key[0]!.toUpperCase() + key.slice(1),
  description: "",
  actions,
  system: true,
  fixed: false,
  version: 1,
  members: 0,
  projects: 0,
  assignable: true,
  ...extra,
});
const member = (roleKey: string, projects = 0): Member => ({
  id: "u",
  membershipId: "m",
  name: "Ana",
  email: "ana@x.test",
  role: roleKey,
  roleLabel: roleKey,
  status: "active",
  mark: "A",
  color: "blue" as Member["color"],
  joined: 0,
  projects: Array.from({ length: projects }, (_, i) => ({
    projectId: `p${i}`,
    projectName: `P${i}`,
    projectSlug: `p${i}`,
    role: "viewer",
    roleLabel: "Viewer",
  })),
});

const owner = role("owner", ["project.read", "organization.owners.manage"], { fixed: true });
const admin = role("admin", ["project.read", "project.write", "organization.members.manage"]);
const developer = role("developer", ["project.read", "project.write"]);
const viewer = role("viewer", ["organization.mail.read"]);
const billing = role("billing", ["console.billing.access"]);

describe("member access", () => {
  test("a role that opens every project is the whole organization; any other is selected projects", () => {
    expect(reachesAllProjects(admin)).toBe(true);
    expect(reachesAllProjects(viewer)).toBe(false);
    expect(accessSummary(member("admin"), admin)).toBe("Whole organization · Admin");
    expect(accessSummary(member("viewer", 3), viewer)).toBe("3 projects");
    expect(accessSummary(member("viewer", 1), viewer)).toBe("1 project");
    expect(accessSummary(member("viewer"), viewer)).toBe("No projects");
    expect(accessSummary(member("billing", 0), billing)).toBe("No projects · Billing");
  });

  test("selected projects use the viewer role; a new whole-organization choice starts at the smallest role", () => {
    expect(roleForAccess("projects", "admin")).toBe(SELECTED_PROJECTS_ROLE);
    expect(roleForAccess("organization", "admin")).toBe("admin");
    expect(defaultWholeRole([owner, admin, developer, viewer])).toBe("developer");
    expect(defaultWholeRole([owner, admin, { ...developer, assignable: false }, viewer])).toBe("admin");
    const custom = role("editor", ["project.read"], { system: false });
    expect(defaultWholeRole([owner, admin, developer, custom])).toBe("developer");
    expect(
      defaultWholeRole([owner, { ...admin, assignable: false }, { ...developer, assignable: false }, custom]),
    ).toBe("editor");
  });
  test("Selected projects is offered only while the viewer role opens no project", () => {
    expect(selectedProjectsBlocked([owner, admin, developer, viewer])).toBeNull();
    const opened = role("viewer", ["project.read"]);
    expect(selectedProjectsBlocked([owner, admin, opened])).toContain("opens every project");
    expect(selectedProjectsBlocked([owner, admin])).toContain("no Viewer role");
    expect(selectedProjectsBlocked([owner, { ...viewer, assignable: false }])).toContain("can't give");
  });
});
