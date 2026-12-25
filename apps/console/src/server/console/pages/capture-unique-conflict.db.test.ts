import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { db, schema } from "@/server/db";
import { runAgainstHeldConflict } from "@/server/db/unique-conflict.test-helpers";

import { createPageCapture, defaultThumbnailConfigHash } from "./captures";
import { testRole } from "@/server/console/authorization/test-helpers";

// Two requests that create a capture under one idempotency key both pass the "is it there?" read; the loser's INSERT meets
// the unique index. The code is written for that: it reads what the winner stored and answers with it. The violation
// reaches it wrapped by Drizzle (the driver error is the `cause`, the wrapper's own `code` is null), so the check has to
// read the chain, or the loser answers a server error and the retry of an idempotent request is lost. The test stops the
// race at the INSERT: another transaction holds the winner's capture set, uncommitted. Runs only with
// PAGES_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; creates and deletes its own fixtures.
const url = process.env.PAGES_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `uniq-cap-${suffix}` };
const project = { id: randomUUID(), slug: `cap-${suffix}` };
const user = { id: randomUUID(), email: `uniq-cap-${suffix}@example.test` };
const site = randomUUID();
const route = randomUUID();
const release = randomUUID();
const releaseRoute = randomUUID();
const artifact = randomUUID();
const artifactVersion = randomUUID();

describeDb("creating a capture on an idempotency key a concurrent request just used", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values({ id: org.id, slug: org.slug, name: "Org" });
    await db.insert(schema.users).values({ id: user.id, primaryEmail: user.email });
    await db.insert(schema.projects).values({ id: project.id, organizationId: org.id, slug: project.slug, name: "Project" });
    await db.insert(schema.pageSites).values({
      id: site,
      organizationId: org.id,
      projectId: project.id,
      slug: `cap-site-${suffix}`,
      defaultHostname: `cap-site-${suffix}.servico.example.test`,
      defaultVisibility: "public",
    });
    await db.insert(schema.pageRoutes).values({ id: route, organizationId: org.id, projectId: project.id, siteId: site, path: "/", matchType: "exact" });
    await db.insert(schema.artifacts).values({ id: artifact, projectId: project.id, slug: `cap-art-${suffix}`, name: "Page" });
    await db.insert(schema.artifactVersions).values({ id: artifactVersion, artifactId: artifact, versionNumber: 1 });
    await db.insert(schema.pageSiteReleases).values({ id: release, organizationId: org.id, projectId: project.id, siteId: site, releaseNumber: 1, status: "active" });
    await db.insert(schema.pageReleaseRoutes).values({
      id: releaseRoute,
      organizationId: org.id,
      projectId: project.id,
      siteId: site,
      releaseId: release,
      routeId: route,
      path: "/",
      matchType: "exact",
      artifactId: artifact,
      artifactVersionId: artifactVersion,
      assetBase: "/",
    });
    await db.update(schema.pageSites).set({ activeReleaseId: release }).where(eq(schema.pageSites.id, site));
  });

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(eq(schema.auditEvents.organizationId, org.id));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, org.id));
    await db.delete(schema.artifacts).where(eq(schema.artifacts.projectId, project.id));
    await db.delete(schema.users).where(eq(schema.users.id, user.id));
  });

  test("the loser of the race answers the winner's capture instead of a server error", async () => {
    const idempotencyKey = `capture-key-${suffix}`;
    const winner = randomUUID();
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.pageCaptureSets).values({
          id: winner,
          organizationId: org.id,
          projectId: project.id,
          siteId: site,
          routeId: route,
          releaseId: release,
          releaseRouteId: releaseRoute,
          sourceArtifactId: artifact,
          sourceArtifactVersionId: artifactVersion,
          configHash: defaultThumbnailConfigHash(),
          idempotencyKey,
        });
      },
      () =>
        createPageCapture({
          input: { path: "/", siteRef: site, idempotencyKey },
          projectRef: project.id,
          requestId: `req-${randomUUID()}`,
          workspace: { mode: "oidc", user: { id: user.id }, organization: { id: org.id, slug: org.slug }, membership: { role: testRole("owner") } } as never,
        }),
    );

    expect(settled).toMatchObject({ status: "fulfilled", value: { id: winner, siteId: site } });
    expect(await db.select().from(schema.pageCaptureSets).where(eq(schema.pageCaptureSets.projectId, project.id))).toHaveLength(1);
  });
});
