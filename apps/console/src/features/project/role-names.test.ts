import { describe, expect, test } from "bun:test";

import { projectRoleNames } from "./role-names";

describe("project role names", () => {
  test("two roles with the same label and different keys read differently", () => {
    const roles = [
      { key: "ops-read", label: "Operação" },
      { key: "ops-admin", label: "Operação" },
      { key: "viewer", label: "Viewer" },
    ];
    const name = projectRoleNames(roles);
    expect(roles.map(name)).toEqual(["Operação (ops-read)", "Operação (ops-admin)", "Viewer"]);
    expect(new Set(roles.map(name)).size).toBe(roles.length);
  });

  test("a label used once keeps its plain text", () => {
    const name = projectRoleNames([{ key: "developer", label: "Developer" }]);
    expect(name({ key: "developer", label: "Developer" })).toBe("Developer");
  });

  test("a label written like another role's label plus key still reads differently", () => {
    const roles = [
      { key: "ops-read", label: "Operação" },
      { key: "ops-admin", label: "Operação" },
      { key: "custom", label: "Operação (ops-read)" },
    ];
    const names = roles.map(projectRoleNames(roles));
    expect(new Set(names).size).toBe(roles.length);
    expect(names).toEqual(["Operação (ops-read)", "Operação (ops-admin)", "Operação (ops-read) (custom)"]);
  });
});
