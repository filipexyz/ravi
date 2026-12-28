import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/postgres-js";

import { testRole } from "@/server/console/authorization/test-helpers";
import { dbClient, schema } from "@/server/db";

import {
  PAGES_RELEASE_ROUTE_INSERT_BATCH_SIZE,
  PAGES_VERSION_LOOKUP_BATCH_SIZE,
  comparePageSiteReleases,
  createPageSiteRelease,
  pagePublishRepositoryForDb,
  type PageObjectStorage,
  type PagePublishContext,
  type PagePublishRepository,
} from "./publish";
import { deleteSyntheticPagesSites, seedSyntheticPagesSite, type SyntheticPagesSite } from "./publish-scale.test-helpers";

// A release copies every route of the active release, and the edge manifest reads the files of every artifact version
// of it. These tests run the real publication against a migrated Postgres and count the statements it sends, so a
// loop per route comes back as a failing budget, not as a slow production request. They also prove what the batch must
// not change: the rows, their order, the manifest, the lock, the rollback and the isolation between sites and
// organizations. Runs only with PAGES_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database;
// creates and deletes its own synthetic fixtures. The budget is written in the publish spec ("Query budget").
const url = process.env.PAGES_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

/** Statements of one publication that do not depend on the number of routes (see the publish spec, "Query budget"). */
const FIXED_STATEMENT_BUDGET = 40;
/** Extra statements allowed between a site of ten routes and one of 1100 (two more route inserts, two more reads, one spare). */
const MAX_BATCH_STATEMENTS = 10;
/** Per route the publication receives: its version and its route are read, and a new route is inserted. */
const STATEMENTS_PER_INPUT_ROUTE = 3;

/** A publication of a 1100-route site must stay far under this, whatever the constants say. */
const MAX_ABSOLUTE_STATEMENTS = 100;

/** The publish spec's formula, "Release Cost And Query Budget", computed from the exported constants. */
function statementCeiling(input: { routes: number; versions: number; inputRoutes: number; isolatedOrigins: boolean }) {
  return (
    FIXED_STATEMENT_BUDGET +
    STATEMENTS_PER_INPUT_ROUTE * input.inputRoutes +
    Math.ceil(input.routes / PAGES_RELEASE_ROUTE_INSERT_BATCH_SIZE) +
    (input.isolatedOrigins ? 2 : 1) * Math.ceil(input.versions / PAGES_VERSION_LOOKUP_BATCH_SIZE)
  );
}

const SIZE = 1100; // 3 route insert statements and 3 file-read statements at 500 per statement
const suffix = randomUUID().slice(0, 8);
const sites: SyntheticPagesSite[] = [];

function contextFor(site: SyntheticPagesSite): PagePublishContext {
  return { actorId: site.userId, actorType: "system", membershipRole: testRole("owner"), organizationId: site.organizationId };
}

/** Counts every statement the repository sends, transactions included. */
function countingRepository() {
  const queries: string[] = [];
  const database = drizzle(dbClient, { schema, logger: { logQuery: (query) => queries.push(query) } });
  const repository = pagePublishRepositoryForDb(database as never, database as never);
  return { queries, repository };
}

function capturingStorage() {
  const manifests: Array<Record<string, any>> = [];
  const storage: PageObjectStorage = {
    stagingPrefix: () => "staging/unused",
    createUploadPolicy: async () => ({}),
    verifyStagedObjects: async () => undefined,
    promoteObject: async () => ({ r2Key: "unused" }),
    writeManifest: async () => ({ r2Key: "unused" }),
    writeSiteManifest: async (input) => {
      manifests.push(JSON.parse(JSON.stringify(input.manifest)));
      return { r2Key: `sites/${input.hostname}/active.json` };
    },
  };
  return { manifests, storage };
}

async function publish(
  site: SyntheticPagesSite,
  repository: PagePublishRepository,
  storage: PageObjectStorage,
  routes: Array<{ path: string; artifactVersionId: string }>,
  extra: { replaceRelease?: boolean } = {},
) {
  return createPageSiteRelease({
    context: contextFor(site),
    input: {
      projectRef: site.projectId,
      siteRef: site.siteId,
      reason: "scale-test",
      routes: routes.map((route) => ({ ...route, matchType: "exact" as const, visibility: "private" as const })),
      ...extra,
    },
    repository,
    requestId: `req-${randomUUID()}`,
    knowledgeHook: () => undefined,
    storage,
  });
}

async function seed(name: string, routeCount: number) {
  const site = await seedSyntheticPagesSite(
    // The global drizzle instance of the test database.
    drizzle(dbClient, { schema }) as never,
    { namespace: `${name}-${suffix}`, routeCount, candidateCount: 8 },
  );
  sites.push(site);
  return site;
}

async function releaseRows(releaseId: string) {
  return dbClient`
    select route_id, path, match_type, priority, artifact_id, artifact_version_id, entrypoint, asset_base, visibility, route_config_json
    from page_release_routes where release_id = ${releaseId} order by path, route_id`;
}

describeDb("publishing a release on a large site", () => {
  // Removing a dozen synthetic sites of up to 1,100 routes cascades through thousands of rows: more than the default 5 s.
  afterAll(async () => {
    await deleteSyntheticPagesSites(drizzle(dbClient, { schema }) as never, sites);
  }, 120_000);

  test("copies the active routes in a fixed number of statements and writes the same release and manifest an oracle expects", async () => {
    const site = await seed("parity", SIZE);
    const { queries, repository } = countingRepository();
    const { manifests, storage } = capturingStorage();
    const replaced = 7;

    const result = await publish(site, repository, storage, [{ path: `/p/${replaced}`, artifactVersionId: site.candidateVersionId(1) }]);

    // The release: every other route in the order the active release lists them (priority, then path, descending),
    // then the new one. The order comes from the database so the test does not depend on its collation.
    const listed = await dbClient`
      select route_id, path from page_release_routes where release_id = ${site.releaseId} order by priority desc, path desc`;
    const expectedRoutes = listed
      .filter((row) => row.route_id !== site.routeId(replaced))
      .map((row) => {
        const index = Number(String(row.path).slice("/p/".length));
        return { routeId: row.route_id as string, path: row.path as string, version: site.versionId(site.versionIndexOf(index)), artifact: site.artifactId(site.versionIndexOf(index)) };
      });
    expectedRoutes.push({ routeId: site.routeId(replaced), path: `/p/${replaced}`, version: site.candidateVersionId(1), artifact: site.artifactId(SIZE + 1) });
    expect(result.routes.map((route) => [route.routeId, route.path, route.artifactVersionId, route.artifactId])).toEqual(
      expectedRoutes.map((route) => [route.routeId, route.path, route.version, route.artifact]),
    );
    expect(result.release.releaseNumber).toBe(2);
    expect(result.release.status).toBe("active");

    const rows = await releaseRows(result.release.id);
    expect(rows).toHaveLength(SIZE);
    expect(rows.map((row) => row.route_id).sort()).toEqual(expectedRoutes.map((route) => route.routeId).sort());
    for (const row of rows) {
      expect(row).toMatchObject({ match_type: "exact", priority: 0, entrypoint: "index.html", visibility: "private", route_config_json: {} });
      expect(row.asset_base).toBe(`/_ravi/assets/${row.artifact_id}/${row.artifact_version_id}/`);
    }
    const [active] = await dbClient`select active_release_id from page_sites where id = ${site.siteId}`;
    expect(active?.active_release_id).toBe(result.release.id);

    // The manifest: routes in the order of the release, one artifact entry per distinct version in order of first use,
    // and the files of that version only, ordered by path.
    const manifest = manifests.at(-1)!;
    expect(manifest.edgeState).toBe("ready");
    expect(manifest.release).toMatchObject({ id: result.release.id, number: 2, manifestHash: result.release.manifestHash });
    expect(manifest.routes.map((route: any) => [route.id, route.bindingId, route.path, route.artifact.versionId])).toEqual(
      result.routes.map((route) => [route.routeId, route.id, route.path, route.artifactVersionId]),
    );
    const firstUse: string[] = [];
    for (const route of result.routes) if (!firstUse.includes(route.artifactVersionId)) firstUse.push(route.artifactVersionId);
    expect(manifest.artifacts.map((artifact: any) => artifact.versionId)).toEqual(firstUse);
    for (const artifact of manifest.artifacts) {
      expect(artifact.files.map((file: any) => file.path)).toEqual(["app.js", "index.html", "style.css"]);
      for (const file of artifact.files) {
        expect(file.r2Key).toBe(`org/${site.organizationId}/project/${site.projectId}/artifact/${artifact.id}/version/${artifact.versionId}/${file.path}`);
      }
    }

    // The cost: constant statements plus one per batch, never one per route. The bounds are literals on purpose: a
    // batch size shrunk to one row, or a read per route, must fail here rather than agree with its own constant.
    const insertStatements = queries.filter((query) => query.startsWith('insert into "page_release_routes"'));
    const fileReads = queries.filter((query) => query.includes('from "assets"'));
    expect(insertStatements).toHaveLength(Math.ceil(SIZE / PAGES_RELEASE_ROUTE_INSERT_BATCH_SIZE));
    expect(fileReads).toHaveLength(Math.ceil(manifest.artifacts.length / PAGES_VERSION_LOOKUP_BATCH_SIZE));
    expect(queries.length).toBeLessThanOrEqual(statementCeiling({ routes: SIZE, versions: manifest.artifacts.length, inputRoutes: 1, isolatedOrigins: false }));
    expect(queries.length).toBeLessThan(MAX_ABSOLUTE_STATEMENTS);
    console.info(`publish statements at ${SIZE} routes: ${queries.length} (${insertStatements.length} route inserts, ${fileReads.length} file reads)`);
  });

  test("the batch sizes keep a statement far under the PostgreSQL limit of 65535 bind parameters and above a handful of rows", () => {
    expect(PAGES_RELEASE_ROUTE_INSERT_BATCH_SIZE * 14).toBeLessThan(65_535);
    expect(PAGES_VERSION_LOOKUP_BATCH_SIZE * 2).toBeLessThan(65_535);
    expect(PAGES_RELEASE_ROUTE_INSERT_BATCH_SIZE).toBeGreaterThanOrEqual(100);
    expect(PAGES_VERSION_LOOKUP_BATCH_SIZE).toBeGreaterThanOrEqual(100);
  });

  test("with isolated origins the grants of ~1000 versions cost one more batched read each, inside the formula", async () => {
    const prior = process.env.RAVI_AUTH_MODE;
    process.env.RAVI_AUTH_MODE = "oidc";
    try {
      const site = await seed("oidc", SIZE);
      const { queries, repository } = countingRepository();
      const { manifests, storage } = capturingStorage();

      const result = await publish(site, repository, storage, [{ path: "/p/4", artifactVersionId: site.candidateVersionId(1) }]);

      const versions = manifests.at(-1)!.artifacts.length;
      expect(versions).toBeGreaterThan(PAGES_VERSION_LOOKUP_BATCH_SIZE); // several batches, so a per-version read would show
      expect(result.routes).toHaveLength(SIZE);
      // File reads for the manifest and version reads for the grants: one statement per batch each, no per-version read.
      expect(queries.filter((query) => query.includes('from "assets"'))).toHaveLength(Math.ceil(versions / PAGES_VERSION_LOOKUP_BATCH_SIZE));
      expect(queries.length).toBeLessThanOrEqual(statementCeiling({ routes: SIZE, versions, inputRoutes: 1, isolatedOrigins: true }));
      expect(queries.length).toBeLessThan(MAX_ABSOLUTE_STATEMENTS);
    } finally {
      if (prior === undefined) delete process.env.RAVI_AUTH_MODE;
      else process.env.RAVI_AUTH_MODE = prior;
    }
  });

  test("a site of ten routes and one of 1100 differ by the batches only, not by a statement per route", async () => {
    const small = await seed("small", 10);
    const large = await seed("large", SIZE);
    const costs: number[] = [];
    for (const site of [small, large]) {
      const { queries, repository } = countingRepository();
      await publish(site, repository, capturingStorage().storage, [{ path: "/p/2", artifactVersionId: site.candidateVersionId(1) }]);
      costs.push(queries.length);
    }
    // 1090 more routes cost a handful of batches (two more route inserts, one more file read), not 2000 statements.
    expect(costs[1]! - costs[0]!).toBeLessThanOrEqual(MAX_BATCH_STATEMENTS);
  });

  test("comparing two releases of a large site reads the files of their versions in batches", async () => {
    const site = await seed("compare", SIZE);
    const { repository } = countingRepository();
    const published = await publish(site, repository, capturingStorage().storage, [{ path: "/p/5", artifactVersionId: site.candidateVersionId(1) }]);
    const reads = countingRepository();

    const comparison = await comparePageSiteReleases({
      context: contextFor(site),
      input: { siteRef: site.siteId, releaseId: published.release.id, baseReleaseId: site.releaseId },
      repository: reads.repository,
    });

    expect(comparison.summary).toMatchObject({ routesChanged: 1, routesAdded: 0, routesRemoved: 0, routesUnchanged: SIZE - 1 });
    expect(comparison.routes.filter((route) => route.status === "changed").map((route) => route.path)).toEqual(["/p/5"]);
    expect(reads.queries.filter((query) => query.includes('from "assets"'))).toHaveLength(2); // ~990 distinct versions, 500 per statement
    expect(reads.queries.length).toBeLessThanOrEqual(MAX_BATCH_STATEMENTS + 10);
  });

  test("replaceRelease writes only the routes given and leaves the previous release to roll back to", async () => {
    const site = await seed("replace", 40);
    const { manifests, storage } = capturingStorage();
    const { repository } = countingRepository();

    const result = await publish(site, repository, storage, [{ path: "/only", artifactVersionId: site.candidateVersionId(1) }], { replaceRelease: true });

    expect(result.routes.map((route) => route.path)).toEqual(["/only"]);
    expect(await releaseRows(result.release.id)).toHaveLength(1);
    expect(await releaseRows(site.releaseId)).toHaveLength(40);
    expect(manifests.at(-1)!.routes.map((route: any) => route.path)).toEqual(["/only"]);
    expect(manifests.at(-1)!.artifacts).toHaveLength(1);
  });

  test("a failure in the middle of the copy leaves no release, no route of it, and the active manifest is repaired to the previous release", async () => {
    const site = await seed("rollback", SIZE);
    const { repository } = countingRepository();
    const { manifests, storage } = capturingStorage();
    const failing: PagePublishRepository = {
      ...repository,
      withTransaction: (fn) =>
        repository.withTransaction((tx) =>
          fn({
            ...tx,
            // The first statement of the copy goes through; the next one fails.
            createReleaseRoutes: async (inputs) => {
              await tx.createReleaseRoutes(inputs.slice(0, PAGES_RELEASE_ROUTE_INSERT_BATCH_SIZE));
              throw new Error("boom after the first batch");
            },
          }),
        ),
    };

    await expect(publish(site, failing, storage, [{ path: "/p/1", artifactVersionId: site.candidateVersionId(1) }])).rejects.toThrow("boom after the first batch");

    const releases = await dbClient`select id from page_site_releases where site_id = ${site.siteId}`;
    expect(releases.map((row) => row.id)).toEqual([site.releaseId]);
    const [rows] = await dbClient`select count(*)::int as n from page_release_routes where site_id = ${site.siteId}`;
    expect(rows?.n).toBe(SIZE);
    const [active] = await dbClient`select active_release_id from page_sites where id = ${site.siteId}`;
    expect(active?.active_release_id).toBe(site.releaseId);
    expect(manifests.at(-1)!.release.id).toBe(site.releaseId);
    expect(manifests.at(-1)!.edgeState).toBe("ready");
    expect(manifests.at(-1)!.routes).toHaveLength(SIZE);
  });

  test("concurrent publications on one site are serialized: none is lost, release numbers are consecutive, each release is the last plus one route", async () => {
    const site = await seed("concurrent", 60);
    const { repository } = countingRepository();
    const writers = 5;

    await Promise.all(
      Array.from({ length: writers }, (_, index) =>
        publish(site, repository, capturingStorage().storage, [{ path: `/new/${index}`, artifactVersionId: site.candidateVersionId(index + 1) }]),
      ),
    );

    const releases = await dbClient`select id, release_number from page_site_releases where site_id = ${site.siteId} order by release_number`;
    expect(releases.map((row) => row.release_number)).toEqual(Array.from({ length: writers + 1 }, (_, index) => index + 1));
    const sizes: number[] = [];
    for (const release of releases) sizes.push((await releaseRows(release.id)).length);
    expect(sizes).toEqual(Array.from({ length: writers + 1 }, (_, index) => 60 + index));
    const [active] = await dbClient`select active_release_id from page_sites where id = ${site.siteId}`;
    expect(active?.active_release_id).toBe(releases.at(-1)!.id);
    const paths = (await releaseRows(releases.at(-1)!.id)).map((row) => row.path);
    for (let index = 0; index < writers; index += 1) expect(paths).toContain(`/new/${index}`);
  });

  test("a publication changes nothing in another organization, and a version of another organization is refused", async () => {
    const mine = await seed("iso-a", 30);
    const theirs = await seed("iso-b", 30);
    const before = {
      releases: await dbClient`select id from page_site_releases where site_id = ${theirs.siteId}`,
      rows: await releaseRows(theirs.releaseId),
      active: await dbClient`select active_release_id from page_sites where id = ${theirs.siteId}`,
    };
    const { repository } = countingRepository();
    const { manifests, storage } = capturingStorage();

    const result = await publish(mine, repository, storage, [{ path: "/p/1", artifactVersionId: mine.candidateVersionId(1) }]);

    expect(result.routes).toHaveLength(30);
    expect(manifests.every((manifest) => manifest.site.organizationId === mine.organizationId)).toBe(true);
    expect([...(await dbClient`select id from page_site_releases where site_id = ${theirs.siteId}`)]).toEqual([...before.releases]);
    expect([...(await releaseRows(theirs.releaseId))]).toEqual([...before.rows]);
    expect([...(await dbClient`select active_release_id from page_sites where id = ${theirs.siteId}`)]).toEqual([...before.active]);

    const refused = countingRepository();
    await expect(
      publish(mine, refused.repository, capturingStorage().storage, [{ path: "/p/2", artifactVersionId: theirs.candidateVersionId(1) }]),
    ).rejects.toMatchObject({ status: 404, payload: { error: "publish_validation_failed" } });
    const mineReleases = await dbClient`select id from page_site_releases where site_id = ${mine.siteId} and organization_id = ${mine.organizationId}`;
    expect(mineReleases).toHaveLength(2);
  });
});
