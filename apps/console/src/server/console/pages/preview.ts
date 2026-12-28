import { and, desc, eq, isNotNull, sql } from "drizzle-orm";

import { db, schema } from "@/server/db";
import {
  effectiveVisibility,
  pagesRouteResolveRepositoryForDb,
  type PagesRouteResolveRepository,
} from "./resolve";

/** The capture whose image is a public page's link preview; the Worker derives its object key from these ids. */
export type PagePreviewCapture = {
  organizationId: string;
  projectId: string;
  artifactId: string;
  artifactVersionId: string;
};

export type PagePreviewCaptureFinder = (input: {
  siteId: string;
  routeId: string;
  artifactVersionId: string;
}) => Promise<PagePreviewCapture | null>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The link preview of a page on a host: its newest ready thumbnail of exactly
 * this version, only while anyone can open the page and only when the
 * screenshot was taken without a sign-in. A capture taken with a member's
 * session may show what only members see, so it never becomes public.
 */
export async function findPublicPagePreview({
  input,
  findCapture = findAnonymousThumbnailCapture,
  repository = pagesRouteResolveRepositoryForDb(),
}: {
  input: { host?: unknown; routeId?: unknown; artifactVersionId?: unknown };
  findCapture?: PagePreviewCaptureFinder;
  repository?: Pick<PagesRouteResolveRepository, "findSiteByHost" | "getActiveRelease" | "listReleaseRoutes">;
}): Promise<PagePreviewCapture | null> {
  const host = typeof input.host === "string" ? input.host : "";
  const routeId = typeof input.routeId === "string" && UUID_PATTERN.test(input.routeId) ? input.routeId : null;
  const artifactVersionId =
    typeof input.artifactVersionId === "string" && UUID_PATTERN.test(input.artifactVersionId)
      ? input.artifactVersionId
      : null;
  if (!host || !routeId || !artifactVersionId) return null;

  const site = await repository.findSiteByHost(host);
  if (!site || site.status !== "active") return null;
  const release = await repository.getActiveRelease(site);
  if (!release) return null;
  const route = (await repository.listReleaseRoutes(release.id)).find(
    (candidate) => candidate.routeId === routeId && candidate.artifactVersionId === artifactVersionId,
  );
  if (!route || effectiveVisibility(site.defaultVisibility, route.visibility) !== "public") return null;

  const capture = await findCapture({ siteId: site.id, routeId, artifactVersionId });
  if (!capture || capture.organizationId !== site.organizationId || capture.projectId !== site.projectId) return null;
  return capture;
}

async function findAnonymousThumbnailCapture(input: {
  siteId: string;
  routeId: string;
  artifactVersionId: string;
}): Promise<PagePreviewCapture | null> {
  const [row] = await db
    .select({
      organizationId: schema.pageCaptureSets.organizationId,
      projectId: schema.pageCaptureSets.projectId,
      artifactId: schema.pageCaptureSets.captureArtifactId,
      artifactVersionId: schema.pageCaptureSets.captureArtifactVersionId,
    })
    .from(schema.pageCaptureSets)
    .innerJoin(schema.pageCaptureImages, eq(schema.pageCaptureImages.captureSetId, schema.pageCaptureSets.id))
    .where(
      and(
        eq(schema.pageCaptureSets.siteId, input.siteId),
        eq(schema.pageCaptureSets.routeId, input.routeId),
        eq(schema.pageCaptureSets.sourceArtifactVersionId, input.artifactVersionId),
        eq(schema.pageCaptureSets.mode, "thumbnail"),
        eq(schema.pageCaptureSets.status, "ready"),
        isNotNull(schema.pageCaptureSets.captureArtifactId),
        isNotNull(schema.pageCaptureSets.captureArtifactVersionId),
        eq(schema.pageCaptureImages.sequence, 0),
        eq(schema.pageCaptureImages.role, "thumbnail"),
        sql`${schema.pageCaptureImages.metadataJson}->>'viewer' = 'anonymous'`,
      ),
    )
    .orderBy(desc(schema.pageCaptureSets.completedAt), desc(schema.pageCaptureSets.createdAt))
    .limit(1);
  if (!row?.artifactId || !row.artifactVersionId) return null;
  return {
    organizationId: row.organizationId,
    projectId: row.projectId,
    artifactId: row.artifactId,
    artifactVersionId: row.artifactVersionId,
  };
}
