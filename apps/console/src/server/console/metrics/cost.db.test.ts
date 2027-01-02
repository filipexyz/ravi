import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { inArray } from "drizzle-orm";

import { usageMetricKeys } from "@/server/console/usage-records";
import { basesCallerForPagesViewer } from "@/server/console/bases/context";
import { queryViewForCaller } from "@/server/console/bases/for-caller";
import { db, schema } from "@/server/db";

import { buildOrgCosts, computeOrgDayCosts, computeOrgStorage, PLATFORM_ORG_KEY, sumOrgDays } from "./cost";
import { syncOrgCostMetrics } from "./cost-sync";
import { resolveMetricsProject } from "./sync";
import { withRoleIds, testRole } from "@/server/console/authorization/test-helpers";

// Organization costs against Postgres. Runs only with METRICS_TEST_DATABASE_URL
// (and DATABASE_URL) pointing at a database with the current schema. Every
// fixture lives in February 2001 so the counts ignore whatever else the
// database holds; the fixtures are deleted afterwards.
const url = process.env.METRICS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgC = { id: randomUUID(), slug: `cost-c-${suffix}` };
const orgD = { id: randomUUID(), slug: `cost-d-${suffix}` };
const project = { id: randomUUID(), slug: `custos-${suffix}` };
const siteId = randomUUID();
const artifactId = randomUUID();
const owner = { id: randomUUID(), primaryEmail: `cost-owner-${suffix}@example.test`, displayName: "Owner" };
// Audit rows outlive their organization (the column is set to null), so they are deleted by id.
const auditIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const DAY = "2001-02-05";
const AT = new Date("2001-02-05T14:00:00Z");
const NOW = new Date("2001-02-10T15:00:00Z");

describeDb("organization cost metrics", () => {
  beforeAll(async () => {
    await db.insert(schema.users).values(owner);
    await db.insert(schema.organizations).values([
      { id: orgC.id, slug: orgC.slug, name: "Org C" },
      { id: orgD.id, slug: orgD.slug, name: "Org D" },
    ]);
    await db.insert(schema.organizationMemberships).values(await withRoleIds({ organizationId: orgC.id, userId: owner.id, role: "owner" }));
    await db.insert(schema.projects).values({ id: project.id, organizationId: orgC.id, slug: project.slug, name: "Custos" });
    await db.insert(schema.pageSites).values({
      id: siteId,
      organizationId: orgC.id,
      projectId: project.id,
      slug: `custos-${suffix}`,
      defaultHostname: `custos-${suffix}.ravi.page`,
      isDefault: true,
    });
    await db.insert(schema.artifacts).values({ id: artifactId, projectId: project.id, slug: "site", name: "Site" });
    await db.insert(schema.assets).values([
      { artifactId, path: "index.html", sizeBytes: 1_500_000 },
      { artifactId, path: "app.js", sizeBytes: 500_000 },
    ]);
    await db.insert(schema.auditEvents).values([
      { id: auditIds[0], organizationId: orgC.id, targetType: "test", actorType: "user", actorId: owner.id, action: "pages.private_route.allowed", createdAt: AT },
      { id: auditIds[1], organizationId: orgC.id, targetType: "test", actorType: "system", actorId: null, action: "bases.view.created", createdAt: AT },
      { id: auditIds[2], organizationId: orgD.id, targetType: "test", actorType: "system", actorId: null, action: "bases.view.created", createdAt: AT },
      { id: auditIds[3], organizationId: null, targetType: "test", actorType: "system", actorId: null, action: "event_plane.cell.reconciliation_report", createdAt: AT },
    ]);
    const usage = (metricKey: string, quantity: string, measurementsJson: Record<string, unknown> = {}) => ({
      organizationId: orgC.id,
      projectId: project.id,
      siteId,
      source: "test",
      eventType: "test",
      metricKey,
      quantity,
      unit: "count",
      measurementsJson,
      idempotencyKey: `cost-test-${randomUUID()}`,
      occurredAt: AT,
      createdAt: AT,
    });
    await db.insert(schema.usageEvents).values([
      usage(usageMetricKeys.pagesRequestsPublic, "1"),
      usage(usageMetricKeys.pagesRequestsPublic, "1"),
      usage(usageMetricKeys.pagesRequestsPrivate, "1"),
      usage(usageMetricKeys.pagesBytesServed, "2000000"),
      usage(usageMetricKeys.pagesChatTextTurns, "1", { estimatedCostUsd: 0.25 }),
    ]);
  });

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.id, auditIds));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgC.id, orgD.id]));
    await db.delete(schema.users).where(inArray(schema.users.id, [owner.id]));
  });

  test("days count written rows per organization, with traffic, recorded spend and the platform's share", async () => {
    const days = await computeOrgDayCosts({ fromDay: "2001-02-01", toDay: "2001-02-09" });
    expect(days.every((day) => day.day === DAY)).toBe(true);
    const by = (orgKey: string) => days.find((day) => day.orgKey === orgKey)!;
    expect(by(orgC.id)).toMatchObject({
      orgName: "Org C",
      rowsTotal: 7,
      rowsShare: 77.8,
      pagesRequests: 3,
      bytesServed: 2_000_000,
      privateOpens: 1,
      pageChatUsd: 0.25,
      meetingsUsd: 0,
    });
    expect(by(orgC.id).rows).toMatchObject({ uso: 5, auditoria: 2, traces: 0 });
    expect(by(orgD.id)).toMatchObject({ rowsTotal: 1, rowsShare: 11.1, pagesRequests: 0 });
    expect(by(PLATFORM_ORG_KEY)).toMatchObject({ rowsTotal: 1, orgName: "Plataforma (sem org)" });
  });

  test("organization totals add the window up and carry stored bytes and the biggest source", async () => {
    const days = await computeOrgDayCosts({ fromDay: "2001-02-01", toDay: "2001-02-09" });
    const orgs = buildOrgCosts({ totals: sumOrgDays(days), storage: await computeOrgStorage() });
    const c = orgs.find((org) => org.orgKey === orgC.id)!;
    expect(c).toMatchObject({ orgSlug: orgC.slug, members: 1, pagesBytes: 2_000_000, storageBytes: 2_000_000, rowsTotal: 7, topSource: "Medição de uso", recordedUsd: 0.25 });
    expect(orgs.find((org) => org.orgKey === orgD.id)).toMatchObject({ rowsTotal: 1, storageBytes: 0, topSource: "Auditoria" });
    expect(orgs.find((org) => org.orgKey === PLATFORM_ORG_KEY)).toMatchObject({ rowsTotal: 1, members: 0 });
  });

  test("sync writes both bases once, a second run writes nothing, and page viewers read the views", async () => {
    const resolved = await resolveMetricsProject(project.id);
    const first = await syncOrgCostMetrics({ project: resolved, now: NOW, requestId: randomUUID() });
    expect(first.days).toMatchObject({ created: 3, updated: 0, from: "2001-01-12", to: "2001-02-10" });
    expect(first.orgs.created).toBeGreaterThanOrEqual(3);

    const second = await syncOrgCostMetrics({ project: resolved, now: NOW, requestId: randomUUID() });
    expect(second.days).toMatchObject({ created: 0, updated: 0, from: "2001-02-09", viewId: first.days.viewId });
    expect(second.orgs).toMatchObject({ created: 0, updated: 0, viewId: first.orgs.viewId });

    const viewer = basesCallerForPagesViewer({
      organizationId: orgC.id,
      userId: owner.id,
      email: owner.primaryEmail,
      pagesSessionId: randomUUID(),
      siteId,
      orgRole: testRole("owner"),
      requestId: randomUUID(),
    });
    const days = await queryViewForCaller(viewer, { projectId: project.id, viewId: first.days.viewId, limit: 50 });
    expect(days.columns).not.toContain("assinatura");
    expect(days.columns).not.toContain("chave");
    expect(days.rows.find((row) => row.values.org === "Org C")!.values).toMatchObject({ linhas_total: 7, linhas_uso: 5, req_pages: 3, mb_servidos: 2, custo_chat_usd: 0.25 });
    const orgs = await queryViewForCaller(viewer, { projectId: project.id, viewId: first.orgs.viewId, limit: 200 });
    expect(orgs.columns).not.toContain("org_id");
    const c = orgs.rows.find((row) => row.values.org === "Org C")!.values;
    expect(c).toMatchObject({ linhas_30d: 7, parcela_escrita_30d: 77.8, pages_mb: 2, armazenamento_mb: 2, custo_registrado_30d_usd: 0.25 });
    // A select reads back as the option id.
    expect(typeof c.principal_fonte).toBe("string");
  });
});
