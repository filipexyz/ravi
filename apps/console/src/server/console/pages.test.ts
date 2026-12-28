import { describe, expect, test } from "bun:test";

import { ConsoleApiError } from "@/server/console/api-error";
import {
  createPageSite,
  listPageSitesForProject,
  updatePageSite,
  type PageSite,
  type PageSitesRepository,
} from "./pages";
import type { ConsoleWorkspace } from "./workspace";
import { testRole } from "@/server/console/authorization/test-helpers";

describe("Ravi Pages site service", () => {
  test("allows one project to own multiple page sites", async () => {
    const repository = createInMemoryPageSitesRepository([
      { id: "proj_1", organizationId: "org_1", slug: "demo-project" },
    ]);

    await createPageSite({
      input: { slug: "demo-site" },
      projectRef: "proj_1",
      repository,
      requestId: "req_1",
      workspace: workspace("org_1"),
    });
    await createPageSite({
      input: { slug: "docs-site" },
      projectRef: "proj_1",
      repository,
      requestId: "req_2",
      workspace: workspace("org_1"),
    });

    const sites = await listPageSitesForProject({
      projectRef: "proj_1",
      repository,
      workspace: workspace("org_1"),
    });

    expect(sites.map((site) => site.slug).sort()).toEqual(["demo-site", "docs-site"]);
    expect(repository.auditEvents.filter((event) => event.action === "page_site.created")).toHaveLength(2);
  });

  test("enforces hosted Pages slug uniqueness globally across projects", async () => {
    const repository = createInMemoryPageSitesRepository([
      { id: "proj_1", organizationId: "org_1", slug: "first" },
      { id: "proj_2", organizationId: "org_1", slug: "second" },
    ]);

    await createPageSite({
      input: { slug: "shared-site" },
      projectRef: "proj_1",
      repository,
      requestId: "req_1",
      workspace: workspace("org_1"),
    });

    await expect(
      createPageSite({
        input: { slug: "shared-site" },
        projectRef: "proj_2",
        repository,
        requestId: "req_2",
        workspace: workspace("org_1"),
      }),
    ).rejects.toBeInstanceOf(ConsoleApiError);

    const rejection = repository.auditEvents.find((event) => event.action === "slug.rejected");
    expect(rejection?.metadataJson).toMatchObject({
      namespace: "page_site",
      reason: "namespace_conflict",
    });
  });

  test("updates a page site default visibility and records an audit event", async () => {
    const repository = createInMemoryPageSitesRepository([
      { id: "proj_1", organizationId: "org_1", slug: "demo-project" },
    ]);

    await createPageSite({
      input: { slug: "demo-site", defaultVisibility: "private" },
      projectRef: "proj_1",
      repository,
      requestId: "req_create",
      workspace: workspace("org_1"),
    });

    const updated = await updatePageSite({
      input: { siteRef: "demo-site", defaultVisibility: "public" },
      projectRef: "proj_1",
      repository,
      requestId: "req_update",
      workspace: workspace("org_1"),
    });

    expect(updated.defaultVisibility).toBe("public");
    expect(repository.auditEvents.find((event) => event.action === "page_site.visibility_updated")?.metadataJson)
      .toMatchObject({
        previousDefaultVisibility: "private",
        defaultVisibility: "public",
      });
  });

  test("allows organization developers to manage Pages sites without explicit project membership", async () => {
    const repository = createInMemoryPageSitesRepository([
      { id: "proj_1", organizationId: "org_1", slug: "demo-project" },
    ]);

    const site = await createPageSite({
      input: { slug: "dev-site" },
      projectRef: "proj_1",
      repository,
      requestId: "req_dev_site",
      workspace: workspace("org_1", { role: "developer", userId: "user_without_project" }),
    });

    expect(site.slug).toBe("dev-site");
  });

  test("lets an organization create sites inside its own reserved namespace", async () => {
    const repository = createInMemoryPageSitesRepository(
      [{ id: "proj_1", organizationId: "org_1", slug: "demo-project" }],
      { org_1: "ravi" },
    );

    const site = await createPageSite({
      input: { slug: "ravi-metrics" },
      projectRef: "proj_1",
      repository,
      requestId: "req_owner_namespace",
      workspace: workspace("org_1"),
    });

    expect(site.slug).toBe("ravi-metrics");
  });

  test("keeps reserved slugs closed to organizations that do not own the namespace", async () => {
    const repository = createInMemoryPageSitesRepository(
      [{ id: "proj_1", organizationId: "org_1", slug: "demo-project" }],
      { org_1: "acme" },
    );

    await expect(
      createPageSite({
        input: { slug: "ravi-metrics" },
        projectRef: "proj_1",
        repository,
        requestId: "req_reserved",
        workspace: workspace("org_1"),
      }),
    ).rejects.toBeInstanceOf(ConsoleApiError);

    expect(repository.auditEvents.find((event) => event.action === "slug.rejected")?.metadataJson).toMatchObject({
      namespace: "page_site",
      reason: "reserved_prefix",
    });
  });

  test("an error that is not a unique violation is not answered with the default site, even when one exists by then", async () => {
    // The default site is the answer to a lost race for it (a unique violation), not to any failure of the INSERT.
    const base = createInMemoryPageSitesRepository([{ id: "proj_1", organizationId: "org_1", slug: "demo-project" }]);
    let lookups = 0;
    const repository: PageSitesRepository = {
      ...base,
      async findDefaultSite(projectId) {
        lookups += 1;
        return lookups === 1 ? null : ({ id: "site_default", projectId, isDefault: true } as PageSite);
      },
      async insertSite() {
        throw new Error("connection lost");
      },
    };

    await expect(
      createPageSite({
        input: { slug: "demo-site", isDefault: true },
        projectRef: "proj_1",
        repository,
        requestId: "req_down",
        workspace: workspace("org_1"),
      }),
    ).rejects.toThrow("connection lost");
  });

  test("a default site committed by a concurrent first ship between the default lookup and the slug lookup is returned, not rejected", async () => {
    // The loser never reaches the INSERT, so no unique violation is raised: the slug lookup finds the winner's site.
    const base = createInMemoryPageSitesRepository([{ id: "proj_1", organizationId: "org_1", slug: "demo-project" }]);
    let lookups = 0;
    const repository: PageSitesRepository = {
      ...base,
      async findDefaultSite(projectId) {
        lookups += 1;
        const found = await base.findDefaultSite(projectId);
        if (lookups === 1) {
          await base.insertSite({
            organizationId: "org_1",
            projectId,
            slug: "demo-site",
            defaultHostname: "demo-site.example",
            defaultVisibility: "private",
            isDefault: true,
            createdByActorType: "user",
            createdByActorId: "user_2",
            metadataJson: {},
          });
        }
        return found;
      },
    };

    const site = await createPageSite({
      input: { slug: "demo-site", isDefault: true },
      projectRef: "proj_1",
      repository,
      requestId: "req_window",
      workspace: workspace("org_1"),
    });

    expect(site.slug).toBe("demo-site");
    expect(site.isDefault).toBe(true);
    expect(base.auditEvents.filter((event) => event.action === "slug.rejected")).toEqual([]);
  });

  test("a default request whose slug is taken and that has no default site yet is still rejected", async () => {
    const base = createInMemoryPageSitesRepository([
      { id: "proj_1", organizationId: "org_1", slug: "demo-project" },
      { id: "proj_2", organizationId: "org_1", slug: "other-project" },
    ]);
    await base.insertSite({
      organizationId: "org_1",
      projectId: "proj_2",
      slug: "demo-site",
      defaultHostname: "demo-site.example",
      defaultVisibility: "private",
      isDefault: true,
      createdByActorType: "user",
      createdByActorId: "user_2",
      metadataJson: {},
    });

    await expect(
      createPageSite({
        input: { slug: "demo-site", isDefault: true },
        projectRef: "proj_1",
        repository: base,
        requestId: "req_taken",
        workspace: workspace("org_1"),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(base.auditEvents.filter((event) => event.action === "slug.rejected")).toHaveLength(1);
  });

  test("a non-default request whose slug is taken is rejected even when the project already has a default site", async () => {
    const base = createInMemoryPageSitesRepository([{ id: "proj_1", organizationId: "org_1", slug: "demo-project" }]);
    await base.insertSite({
      organizationId: "org_1",
      projectId: "proj_1",
      slug: "demo-site",
      defaultHostname: "demo-site.example",
      defaultVisibility: "private",
      isDefault: true,
      createdByActorType: "user",
      createdByActorId: "user_1",
      metadataJson: {},
    });

    await expect(
      createPageSite({
        input: { slug: "demo-site", isDefault: false },
        projectRef: "proj_1",
        repository: base,
        requestId: "req_nondefault",
        workspace: workspace("org_1"),
      }),
    ).rejects.toMatchObject({ status: 409 });
  });
});

function workspace(
  organizationId: string,
  options: { role?: string; userId?: string } = {},
): ConsoleWorkspace {
  return {
    mode: "anonymous",
    organization: {
      id: organizationId,
    },
    membership: {
      role: testRole(options.role ?? "owner"),
    },
    user: {
      id: options.userId ?? "user_1",
    },
  } as ConsoleWorkspace;
}

function createInMemoryPageSitesRepository(
  projects: Array<{ id: string; organizationId: string; slug: string }>,
  organizationSlugs: Record<string, string> = {},
): PageSitesRepository & { auditEvents: Array<{ action: string; metadataJson: Record<string, unknown> }> } {
  const sites: PageSite[] = [];
  const auditEvents: Array<{ action: string; metadataJson: Record<string, unknown> }> = [];

  return {
    auditEvents,

    async findDefaultSite(projectId) {
      return sites.find((site) => site.projectId === projectId && site.isDefault) ?? null;
    },

    async findOrganizationSlug(organizationId) {
      return organizationSlugs[organizationId];
    },

    async findProjectMembership(projectId, userId) {
      if (projectId === "proj_1" && userId === "user_1") {
        return { role: testRole("developer", "project"), status: "active" };
      }
      return null;
    },

    async findProjectByRef(organizationId, projectRef) {
      return (
        projects.find(
          (project) =>
            project.organizationId === organizationId && (project.id === projectRef || project.slug === projectRef),
        ) ?? null
      );
    },

    async findSiteBySlug(slug) {
      return sites.find((site) => site.slug === slug) ?? null;
    },

    async getSiteByRef(organizationId, siteRef) {
      return (
        sites.find((site) => site.organizationId === organizationId && (site.id === siteRef || site.slug === siteRef)) ??
        null
      );
    },

    async insertAudit(input) {
      auditEvents.push({
        action: input.action,
        metadataJson: input.metadataJson,
      });
    },

    async insertSite(input) {
      const now = new Date();
      const site = {
        id: `site_${sites.length + 1}`,
        organizationId: input.organizationId,
        projectId: input.projectId,
        slug: input.slug,
        defaultHostname: input.defaultHostname,
        defaultVisibility: input.defaultVisibility,
        activeReleaseId: null,
        isDefault: input.isDefault,
        status: "active",
        createdByActorType: input.createdByActorType,
        createdByActorId: input.createdByActorId,
        metadataJson: input.metadataJson,
        createdAt: now,
        updatedAt: now,
      } as PageSite;
      sites.push(site);
      return site;
    },

    async listSites(projectId) {
      return sites.filter((site) => site.projectId === projectId);
    },

    async updateSiteVisibility(input) {
      const index = sites.findIndex((item) => item.id === input.siteId);
      const site = sites[index];
      if (!site) throw new Error("Site not found.");
      const updated = {
        ...site,
        defaultVisibility: input.defaultVisibility,
        updatedAt: input.now,
      };
      sites[index] = updated;
      return updated;
    },
  };
}
