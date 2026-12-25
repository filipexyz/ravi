import { describe, expect, test } from "bun:test";

import { diagnosePagesAccess, type PagesAccessDiagnoseRepository } from "./access-diagnose";
import { testRole } from "@/server/console/authorization/test-helpers";
import type { MemberRole } from "@/server/console/authorization";

describe("Ravi Pages access diagnosis", () => {
  test("explains a protected route on a public site as project-read gated", async () => {
    const repository = inMemoryPagesAccessDiagnoseRepository({
      targetOrgMembership: { role: testRole("developer"), status: "active" },
    });

    const diagnosis = await diagnosePagesAccess({
      input: {
        projectRef: "cliente-1-lab",
        targetUrl: "https://cliente-1-orcamento.example.test/",
        userRef: "pessoa-3@example.test",
        workspace: ownerWorkspace(),
      },
      repository,
    });

    expect(diagnosis.site).toMatchObject({
      defaultVisibility: "public",
      slug: "cliente-1-orcamento",
    });
    expect(diagnosis.route).toMatchObject({
      effectiveVisibility: "protected_link",
      path: "/",
      visibility: "protected_link",
    });
    expect(diagnosis.access).toEqual({
      allowed: true,
      canAccessProject: true,
      reason: "project_read_allowed",
      requiredAccess: "project_read",
    });
  });

  test("shows when an organization viewer lacks explicit project access", async () => {
    const repository = inMemoryPagesAccessDiagnoseRepository({
      targetOrgMembership: { role: testRole("viewer"), status: "active" },
      targetProjectMembership: null,
    });

    const diagnosis = await diagnosePagesAccess({
      input: {
        projectRef: "cliente-1-lab",
        targetUrl: "https://cliente-1-orcamento.example.test/",
        userRef: "pessoa-3@example.test",
        workspace: ownerWorkspace(),
      },
      repository,
    });

    expect(diagnosis.organizationMembership).toEqual({ role: testRole("viewer"), status: "active" });
    expect(diagnosis.projectMembership).toBeNull();
    expect(diagnosis.access).toEqual({
      allowed: false,
      canAccessProject: false,
      reason: "project_forbidden",
      requiredAccess: "project_read",
    });
  });

  test("does not require user membership for public routes", async () => {
    const repository = inMemoryPagesAccessDiagnoseRepository({
      routeVisibility: "public",
      targetUser: null,
    });

    const diagnosis = await diagnosePagesAccess({
      input: {
        projectRef: "cliente-1-lab",
        targetUrl: "https://cliente-1-orcamento.example.test/",
        userRef: "pessoa-4@example.test",
        workspace: ownerWorkspace(),
      },
      repository,
    });

    expect(diagnosis.targetUser).toBeNull();
    expect(diagnosis.route?.effectiveVisibility).toBe("public");
    expect(diagnosis.access).toEqual({
      allowed: true,
      canAccessProject: null,
      reason: "public_route",
      requiredAccess: "none",
    });
  });
});

function ownerWorkspace() {
  return {
    organization: { id: "org_cliente-1" },
    user: { id: "user_owner" },
    membership: { role: testRole("owner") },
  };
}

function inMemoryPagesAccessDiagnoseRepository({
  routeVisibility = "protected_link",
  targetOrgMembership = { role: testRole("developer"), status: "active" },
  targetProjectMembership = null,
  targetUser = {
    displayName: "Pessoa 3",
    id: "user_pessoa_3",
    primaryEmail: "pessoa-3@example.test",
    status: "active",
  },
}: {
  routeVisibility?: "public" | "private" | "protected_link";
  targetOrgMembership?: { role: MemberRole; status: string } | null;
  targetProjectMembership?: { role: MemberRole; status: string } | null;
  targetUser?: { displayName: string | null; id: string; primaryEmail: string; status: string } | null;
} = {}): PagesAccessDiagnoseRepository {
  const project = {
    id: "proj_cliente-1_lab",
    name: "Cliente 1 Lab",
    organizationId: "org_cliente-1",
    slug: "cliente-1-lab",
    status: "active",
  };
  const site = {
    activeReleaseId: "rel_4",
    defaultHostname: "cliente-1-orcamento.example.test",
    defaultVisibility: "public" as const,
    id: "site_orcamento",
    organizationId: "org_cliente-1",
    projectId: "proj_cliente-1_lab",
    slug: "cliente-1-orcamento",
    status: "active",
  };

  return {
    async findOrganizationMembership(input) {
      if (input.userId === "user_owner") return { role: testRole("owner"), status: "active" };
      return targetOrgMembership;
    },
    async findProjectByRef(input) {
      return input.organizationId === "org_cliente-1" && input.projectRef === "cliente-1-lab" ? project : null;
    },
    async findProjectMembership(input) {
      if (input.userId === "user_owner") return null;
      return targetProjectMembership;
    },
    async findSiteByHost(host) {
      return host === "cliente-1-orcamento.example.test" ? site : null;
    },
    async findUserByRef(userRef) {
      return userRef === targetUser?.primaryEmail || userRef === targetUser?.id ? targetUser : null;
    },
    async getActiveRelease(inputSite) {
      return inputSite.id === site.id ? { id: "rel_4", releaseNumber: 4, status: "active" } : null;
    },
    async listReleaseRoutes(releaseId) {
      return releaseId === "rel_4"
        ? [
            {
              id: "release_route_home",
              matchType: "spa",
              path: "/",
              priority: 0,
              routeId: "route_home",
              visibility: routeVisibility,
            },
          ]
        : [];
    },
  };
}
