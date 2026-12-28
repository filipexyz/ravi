import { describe, expect, test } from "bun:test";

import { projectOwnedPagesSlug } from "./project-owned";

describe("project-owned Ravi Pages slug", () => {
  test("uses organization-project ordering for the default hosted slug", () => {
    expect(projectOwnedPagesSlug({ organizationSlug: "cliente-1", projectSlug: "core" })).toBe("cliente-1-core");
    expect(projectOwnedPagesSlug({ organizationSlug: "luis", projectSlug: "core" })).toBe("luis-core");
  });
});
