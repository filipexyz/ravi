// A synthetic Pages site of N routes for the scale tests and for `scripts/pages-publish-scale-bench.ts`: one
// organization, one project, one site, an active release of `routeCount` routes (`/p/<i>`, three files each, every
// tenth route sharing the artifact version of the one before it) and `candidateCount` extra artifact versions that a
// test can publish. Every id derives from `namespace` (empty is allowed), so two seeds of the same namespace are
// identical, and two namespaces never collide. `label` names the organization, project, site and host (default: the
// namespace, or "bench" without one). Synthetic data only: nothing here reads or writes anything but the given database.

import { createHash } from "node:crypto";

import { eq, inArray } from "drizzle-orm";

import { db, schema } from "@/server/db";

type Database = typeof db;

export const SYNTHETIC_FILES = ["index.html", "app.js", "style.css"] as const;

export function syntheticUuid(namespace: string, kind: string, index = 0) {
  const hex = createHash("md5").update(namespace ? `${namespace}:${kind}:${index}` : `${kind}:${index}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export type SyntheticPagesSite = {
  namespace: string;
  organizationId: string;
  userId: string;
  projectId: string;
  siteId: string;
  hostname: string;
  releaseId: string;
  routeCount: number;
  /** Index of the artifact whose version route `index` uses (every tenth route shares the one before it). */
  versionIndexOf(routeIndex: number): number;
  artifactId(index: number): string;
  versionId(index: number): string;
  routeId(index: number): string;
  /** The version of candidate `n`, an artifact that no route uses yet. */
  candidateVersionId(n: number): string;
};

const chunked = <T>(items: T[], size: number) => {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
};

export async function seedSyntheticPagesSite(
  database: Database,
  options: { namespace: string; routeCount: number; candidateCount: number; label?: string },
): Promise<SyntheticPagesSite> {
  const { namespace, routeCount, candidateCount } = options;
  const label = options.label ?? (namespace || "bench");
  const id = (kind: string, index = 0) => syntheticUuid(namespace, kind, index);
  const versionIndexOf = (routeIndex: number) => (routeIndex % 10 === 9 ? routeIndex - 1 : routeIndex);
  const site: SyntheticPagesSite = {
    namespace,
    organizationId: id("org"),
    userId: id("user"),
    projectId: id("project"),
    siteId: id("site"),
    hostname: `${label}.pages.example.invalid`,
    releaseId: id("release", 1),
    routeCount,
    versionIndexOf,
    artifactId: (index) => id("artifact", index),
    versionId: (index) => id("version", index),
    routeId: (index) => id("route", index),
    candidateVersionId: (n) => id("version", routeCount + n),
  };

  await database.insert(schema.organizations).values({ id: site.organizationId, slug: label, name: label });
  await database.insert(schema.users).values({ id: site.userId, primaryEmail: `${label}@example.invalid` });
  await database.insert(schema.projects).values({ id: site.projectId, organizationId: site.organizationId, slug: label, name: label });
  await database.insert(schema.pageSites).values({
    id: site.siteId,
    organizationId: site.organizationId,
    projectId: site.projectId,
    slug: label,
    defaultHostname: site.hostname,
    defaultVisibility: "private",
    isDefault: true,
    status: "active",
    createdByActorType: "system",
    metadataJson: {},
  });

  const artifactCount = routeCount + candidateCount;
  const artifacts = Array.from({ length: artifactCount }, (_, index) => ({
    id: site.artifactId(index),
    projectId: site.projectId,
    slug: `a-${index}`,
    name: `a-${index}`,
    status: "active" as const,
  }));
  const versions = artifacts.map((artifact, index) => ({
    id: site.versionId(index),
    artifactId: artifact.id,
    versionNumber: 1,
    status: "ready" as const,
    sha256: `sha-v-${index}`,
    metadataJson: { packageManifest: { entrypoint: "index.html", files: SYNTHETIC_FILES.map((path) => ({ path })) } },
  }));
  const assets = versions.flatMap((version, index) =>
    SYNTHETIC_FILES.map((path) => ({
      artifactId: version.artifactId,
      artifactVersionId: version.id,
      path,
      mimeType: path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html",
      sizeBytes: 1000 + index,
      sha256: `sha-${index}-${path}`,
      visibility: "private" as const,
      storageJson: {
        r2Key: `org/${site.organizationId}/project/${site.projectId}/artifact/${version.artifactId}/version/${version.id}/${path}`,
      },
    })),
  );
  for (const rows of chunked(artifacts, 400)) await database.insert(schema.artifacts).values(rows);
  for (const rows of chunked(versions, 400)) await database.insert(schema.artifactVersions).values(rows);
  for (const rows of chunked(assets, 400)) await database.insert(schema.assets).values(rows);

  const routes = Array.from({ length: routeCount }, (_, index) => ({
    id: site.routeId(index),
    organizationId: site.organizationId,
    projectId: site.projectId,
    siteId: site.siteId,
    path: `/p/${index}`,
    matchType: "exact" as const,
    priority: 0,
    defaultVisibility: "private" as const,
    visibility: "private" as const,
  }));
  for (const rows of chunked(routes, 400)) await database.insert(schema.pageRoutes).values(rows);

  await database.insert(schema.pageSiteReleases).values({
    id: site.releaseId,
    organizationId: site.organizationId,
    projectId: site.projectId,
    siteId: site.siteId,
    releaseNumber: 1,
    status: "active",
    reason: "seed",
    manifestHash: "seed",
    createdByActorType: "system",
    activatedAt: new Date(),
  });
  const releaseRoutes = routes.map((route, index) => {
    const shared = versionIndexOf(index);
    return {
      organizationId: site.organizationId,
      projectId: site.projectId,
      siteId: site.siteId,
      releaseId: site.releaseId,
      routeId: route.id,
      path: route.path,
      matchType: "exact" as const,
      priority: 0,
      artifactId: site.artifactId(shared),
      artifactVersionId: site.versionId(shared),
      entrypoint: "index.html",
      assetBase: `/_ravi/assets/${site.artifactId(shared)}/${site.versionId(shared)}/`,
      visibility: "private" as const,
      routeConfigJson: {},
    };
  });
  for (const rows of chunked(releaseRoutes, 400)) await database.insert(schema.pageReleaseRoutes).values(rows);
  await database.update(schema.pageSites).set({ activeReleaseId: site.releaseId }).where(eq(schema.pageSites.id, site.siteId));
  return site;
}

/** Removes seeded sites. The routes of a release are RESTRICT references, so they go before the rows they point to. */
export async function deleteSyntheticPagesSites(database: Database, sites: SyntheticPagesSite[]) {
  if (sites.length === 0) return;
  const organizationIds = sites.map((site) => site.organizationId);
  await database.delete(schema.pageReleaseRoutes).where(inArray(schema.pageReleaseRoutes.organizationId, organizationIds));
  await database.delete(schema.auditEvents).where(inArray(schema.auditEvents.organizationId, organizationIds));
  await database.delete(schema.organizations).where(inArray(schema.organizations.id, organizationIds));
  await database.delete(schema.users).where(inArray(schema.users.id, sites.map((site) => site.userId)));
}
