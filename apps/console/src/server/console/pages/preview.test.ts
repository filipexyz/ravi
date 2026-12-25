import { expect, mock, test } from "bun:test";

import { findPublicPagePreview, type PagePreviewCapture } from "./preview";
import type { PagesResolveRoute, PagesResolveSite } from "./resolve";

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const SITE_ID = "00000000-0000-4000-8000-000000000003";
const ROUTE_ID = "00000000-0000-4000-8000-000000000004";
const VERSION_ID = "00000000-0000-4000-8000-000000000005";
const CAPTURE: PagePreviewCapture = {
  organizationId: ORG_ID,
  projectId: PROJECT_ID,
  artifactId: "00000000-0000-4000-8000-000000000006",
  artifactVersionId: "00000000-0000-4000-8000-000000000007",
};

function site(overrides: Partial<PagesResolveSite> = {}): PagesResolveSite {
  return {
    id: SITE_ID,
    organizationId: ORG_ID,
    projectId: PROJECT_ID,
    defaultHostname: "acme-site.servico.example.test",
    defaultVisibility: "public",
    activeReleaseId: "00000000-0000-4000-8000-000000000008",
    status: "active",
    ...overrides,
  };
}

function route(overrides: Partial<PagesResolveRoute> = {}): PagesResolveRoute {
  return {
    id: "00000000-0000-4000-8000-000000000009",
    routeId: ROUTE_ID,
    path: "/",
    matchType: "spa",
    priority: 0,
    artifactId: "00000000-0000-4000-8000-000000000010",
    artifactVersionId: VERSION_ID,
    entrypoint: "index.html",
    assetBase: "/",
    visibility: "public",
    ...overrides,
  };
}

function lookup(options: { site?: PagesResolveSite | null; routes?: PagesResolveRoute[]; capture?: PagePreviewCapture | null } = {}) {
  const findCapture = mock(async () => (options.capture === undefined ? CAPTURE : options.capture));
  return {
    findCapture,
    run: (input: Record<string, unknown> = {}) =>
      findPublicPagePreview({
        input: { host: "acme-site.servico.example.test", routeId: ROUTE_ID, artifactVersionId: VERSION_ID, ...input },
        findCapture,
        repository: {
          findSiteByHost: mock(async () => (options.site === undefined ? site() : options.site)),
          getActiveRelease: mock(async () => ({ id: "00000000-0000-4000-8000-000000000008", releaseNumber: 1, status: "active" as const })),
          listReleaseRoutes: mock(async () => options.routes ?? [route()]),
        },
      }),
  };
}

test("names the anonymous screenshot of a public page's current version", async () => {
  const { findCapture, run } = lookup();
  expect(await run()).toEqual(CAPTURE);
  expect(findCapture).toHaveBeenCalledWith({ siteId: SITE_ID, routeId: ROUTE_ID, artifactVersionId: VERSION_ID });
});

test("has no preview for a page anyone can't open", async () => {
  for (const options of [
    { routes: [route({ visibility: "private" })] },
    { routes: [route({ visibility: "protected_link" })] },
    { routes: [route({ visibility: "password" })] },
    { site: site({ defaultVisibility: "private" }) },
  ]) {
    const { findCapture, run } = lookup(options);
    expect(await run()).toBeNull();
    expect(findCapture).not.toHaveBeenCalled();
  }
});

test("has no preview for an older version, another host's route or a malformed request", async () => {
  expect(await lookup({ routes: [route({ artifactVersionId: "00000000-0000-4000-8000-000000000011" })] }).run()).toBeNull();
  expect(await lookup({ site: null }).run()).toBeNull();
  expect(await lookup().run({ routeId: "../x" })).toBeNull();
  expect(await lookup().run({ host: 42 })).toBeNull();
});

test("has no preview without an anonymous screenshot, or with one from another project", async () => {
  expect(await lookup({ capture: null }).run()).toBeNull();
  expect(await lookup({ capture: { ...CAPTURE, projectId: "00000000-0000-4000-8000-000000000012" } }).run()).toBeNull();
});
