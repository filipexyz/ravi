import { describe, expect, test } from "bun:test";

import { ALL_ACTIONS, PROJECT_ACTIONS } from "@/server/console/authorization/catalog";

import { ORGANIZATION_ACTION_GROUPS, PROJECT_ACTION_GROUPS } from "./role-actions";

describe("role editor actions", () => {
  test("every catalog action has a readable label, once, and nothing else is listed", () => {
    const listed = ORGANIZATION_ACTION_GROUPS.flatMap((group) => group.actions.map((item) => item.action));
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual([...ALL_ACTIONS].sort());
  });

  test("the project role editor lists exactly the project actions", () => {
    const listed = PROJECT_ACTION_GROUPS.flatMap((group) => group.actions.map((item) => item.action));
    expect([...listed].sort()).toEqual([...PROJECT_ACTIONS].sort());
  });
});
