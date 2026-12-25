import { describe, expect, test } from "bun:test";

import { intersectRoles, isOwnerRole, noRole, roleAllows, roleCovers, systemRole } from "./roles";
import { testRole } from "./test-helpers";

describe("roles as rows", () => {
  test("a role's actions cannot be changed by whoever holds the role", () => {
    const role = testRole("viewer");
    const actions = role.actions as Set<string>;
    expect(() => actions.add("organization.owners.manage")).toThrow();
    expect(() => actions.delete("project.read")).toThrow();
    expect(() => actions.clear()).toThrow();
    expect(roleAllows(role, "organization.owners.manage" as never)).toBe(false);
  });

  test("two roles with the same actions compare equal", () => {
    expect(testRole("developer")).toEqual(testRole("developer"));
  });

  test("the owner role holds every action; a delegated or system role is never the owner role", () => {
    const owner = testRole("owner");
    expect(isOwnerRole(owner)).toBe(true);
    expect(isOwnerRole(intersectRoles(owner, owner))).toBe(false);
    expect(isOwnerRole(systemRole("org"))).toBe(false);
  });

  test("intersection holds only what both hold; no role holds nothing", () => {
    const both = intersectRoles(testRole("billing"), testRole("developer"));
    expect([...both.actions]).toEqual([]);
    expect(noRole("org").actions.size).toBe(0);
  });

  test("covering: an admin covers a developer, not the owner role", () => {
    expect(roleCovers(testRole("admin"), testRole("developer"))).toBe(true);
    expect(roleCovers(testRole("admin"), testRole("owner"))).toBe(false);
    expect(roleCovers(null, testRole("viewer"))).toBe(false);
  });
});
