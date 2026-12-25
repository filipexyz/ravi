import { describe, expect, test } from "bun:test";

import { testRole } from "@/server/console/authorization/test-helpers";

import { organizationRoleCanAccessProject, organizationRoleCanAccessAllProjects, projectRoleCan } from "./project-access";

const org = (key: string) => testRole(key, "organization");
const project = (key: string) => testRole(key, "project");

describe("Console project access roles", () => {
  test("lets organization developers read and write every project without making them project admins", () => {
    expect(organizationRoleCanAccessProject(org("developer"), "read")).toBe(true);
    expect(organizationRoleCanAccessProject(org("developer"), "write")).toBe(true);
    expect(organizationRoleCanAccessProject(org("developer"), "admin")).toBe(false);
    expect(organizationRoleCanAccessAllProjects(org("developer"))).toBe(true);
  });

  test("keeps viewer and billing members on explicit project memberships", () => {
    expect(organizationRoleCanAccessProject(org("viewer"), "read")).toBe(false);
    expect(organizationRoleCanAccessProject(org("billing"), "read")).toBe(false);
    expect(projectRoleCan(project("viewer"), "read")).toBe(true);
    expect(projectRoleCan(project("viewer"), "write")).toBe(false);
  });

  test("a role only counts in its own scope", () => {
    // A project role never opens every project, and an organization role is not a project membership.
    expect(organizationRoleCanAccessProject(project("project_admin"), "read")).toBe(false);
    expect(projectRoleCan(org("owner"), "read")).toBe(false);
  });
});
