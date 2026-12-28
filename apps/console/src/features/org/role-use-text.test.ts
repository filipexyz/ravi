import { describe, expect, test } from "bun:test";

import { roleUseText } from "./role-queries";

describe("roleUseText", () => {
  test("an organization role says only how many people hold it", () => {
    expect(roleUseText({ scope: "organization", members: 0, projects: 0 })).toBe("0 people");
    expect(roleUseText({ scope: "organization", members: 1, projects: 0 })).toBe("1 person");
    expect(roleUseText({ scope: "organization", members: 3, projects: 0 })).toBe("3 people");
  });

  test("a project role says how many people and on how many projects", () => {
    expect(roleUseText({ scope: "project", members: 2, projects: 3 })).toBe("2 people · 3 projects");
    expect(roleUseText({ scope: "project", members: 1, projects: 1 })).toBe("1 person · 1 project");
  });

  test("a project role nobody holds does not mention projects", () => {
    expect(roleUseText({ scope: "project", members: 0, projects: 0 })).toBe("0 people");
  });
});
