import { describe, expect, test } from "bun:test";

import { localDay, parseExcludedOrgIds, shiftDay } from "./compute";
import { buildOrgCosts, PLATFORM_ORG_KEY, sumOrgDays } from "./cost";
import { ORG_DAYS_BASE, ORGS_BASE, orgDayValues, orgValues } from "./cost-sync";
import { METRICS_DASHBOARD_USES, renderMetricsDashboard } from "./dashboard";
import { handleMetricsTickHttp } from "./http";
import { dayValues, fingerprint, personValues } from "./sync";

const DAYS_VIEW = "0b0b0b0b-0000-4000-8000-000000000001";
const PEOPLE_VIEW = "0b0b0b0b-0000-4000-8000-000000000002";

describe("metrics helpers", () => {
  test("local days follow São Paulo, and shifting crosses months", () => {
    expect(localDay(new Date("2026-10-18T02:00:00Z"))).toBe("2026-10-17");
    expect(localDay(new Date("2026-10-18T03:00:00Z"))).toBe("2026-10-18");
    expect(shiftDay("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftDay("2026-12-31", 1)).toBe("2027-01-01");
  });

  test("excluded org ids keep only uuids", () => {
    expect(parseExcludedOrgIds(` ${DAYS_VIEW.toUpperCase()}, nope,,${PEOPLE_VIEW}`)).toEqual([DAYS_VIEW, PEOPLE_VIEW]);
    expect(parseExcludedOrgIds(undefined)).toEqual([]);
  });

  test("the fingerprint ignores key order and changes with any value", () => {
    expect(fingerprint({ a: 1, b: [2] })).toBe(fingerprint({ b: [2], a: 1 }));
    expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }));
  });

  test("row values use the base keys", () => {
    expect(
      Object.keys(
        dayValues({
          day: "2026-10-18",
          activePeople: 1,
          activePeople7d: 2,
          activePeople30d: 3,
          activeOrgs7d: 1,
          newPeople: 0,
          publishers7d: 1,
          publishes: 1,
          readers7d: 0,
          publicRequests: 10,
          privateRequests: 2,
          visitedSites: 1,
          activeInstallations7d: 1,
        }),
      ),
    ).toContain("pessoas_7d");
    const person = personValues({
      userId: DAYS_VIEW,
      name: "Ana",
      email: "ana@example.test",
      organizations: ["A", "B"],
      joinedAt: "2026-10-18T02:00:00.000Z",
      lastActiveAt: "2026-10-18T12:00:00.000Z",
      actions30d: 3,
      publishes30d: 1,
      pageOpens30d: 0,
      usesCli30d: true,
      active7d: true,
      areas30d: ["Pages", "CLI"],
      staff: false,
    });
    expect(person).toMatchObject({ orgs: "A, B", entrou_em: "2026-10-17", user_id: DAYS_VIEW, areas: ["Pages", "CLI"] });
  });
});

describe("metrics dashboard", () => {
  test("carries only the view ids and calls only the declared connectors", () => {
    const html = renderMetricsDashboard({ daysViewId: DAYS_VIEW, peopleViewId: PEOPLE_VIEW.toUpperCase() });
    expect(html).toContain(`"daysView":"${DAYS_VIEW}"`);
    expect(html).toContain(`"peopleView":"${PEOPLE_VIEW}"`);
    expect(html).not.toContain("__RAVI_METRICS_CONFIG__");
    const called = new Set(html.match(/ravi\.bases\.[a-z.]+/g));
    expect([...called].sort()).toEqual([...METRICS_DASHBOARD_USES].sort());
  });

  test("refuses anything but uuids", () => {
    expect(() => renderMetricsDashboard({ daysViewId: '"></script>', peopleViewId: PEOPLE_VIEW })).toThrow();
  });
});

describe("organization cost rows", () => {
  const day = {
    day: "2026-11-10",
    orgKey: "0b0b0b0b-0000-4000-8000-000000000003",
    orgName: "Org",
    rows: { uso: 6, auditoria: 3, traces: 0, bases: 1, inbox: 0, mcp: 0, runtime: 0 },
    rowsTotal: 10,
    rowsShare: 50,
    pagesRequests: 4,
    bytesServed: 3_500_000,
    privateOpens: 2,
    pageChatUsd: 0.123456,
    meetingsUsd: 1,
    cloudAgentsUsd: 0,
  };

  test("row values use the base keys, and every key but the fingerprint is written", () => {
    const dayKeys = ORG_DAYS_BASE.properties.map((property) => property.key).filter((key) => key !== "assinatura");
    expect(Object.keys(orgDayValues(day)).sort()).toEqual(dayKeys.sort());
    expect(orgDayValues(day)).toMatchObject({ chave: `2026-11-10:${day.orgKey}`, mb_servidos: 3.5, custo_chat_usd: 0.1235, linhas_uso: 6 });

    const [org, platform] = buildOrgCosts({
      totals: sumOrgDays([day, { ...day, orgKey: PLATFORM_ORG_KEY, orgName: "Plataforma (sem org)", rows: { ...day.rows, uso: 0, auditoria: 9 }, pageChatUsd: 0, meetingsUsd: 0 }]),
      storage: [{ orgKey: day.orgKey, orgName: "Org", orgSlug: "org", members: 2, pagesBytes: 1_000_000, mailBytes: 0, knowledgeBytes: 250_000 }],
    });
    const orgKeys = ORGS_BASE.properties.map((property) => property.key).filter((key) => key !== "assinatura");
    expect(Object.keys(orgValues(org!)).sort()).toEqual(orgKeys.sort());
    expect(orgValues(org!)).toMatchObject({ parcela_escrita_30d: 50, principal_fonte: "Medição de uso", armazenamento_mb: 1.25, parcela_armazenamento: 100, custo_registrado_30d_usd: 1.1235 });
    expect(platform).toMatchObject({ orgKey: PLATFORM_ORG_KEY, topSource: "Auditoria", storageBytes: 0 });
  });

  test("an organization with nothing written, served or stored has no row", () => {
    expect(buildOrgCosts({ totals: [], storage: [{ orgKey: day.orgKey, orgName: "Org", orgSlug: "org", members: 3, pagesBytes: 0, mailBytes: 0, knowledgeBytes: 0 }] })).toEqual([]);
  });
});

describe("metrics tick auth", () => {
  test("the cron needs CRON_SECRET and skips an unconfigured project", async () => {
    const request = (auth?: string) =>
      new Request("https://console.ravi.bot/api/internal/admin/metrics/tick", { headers: auth ? { authorization: auth } : {} });
    expect((await handleMetricsTickHttp(request(), { cronSecret: "" })).status).toBe(503);
    expect((await handleMetricsTickHttp(request("Bearer wrong"), { cronSecret: "s3cret" })).status).toBe(401);
    const skipped = await handleMetricsTickHttp(request("Bearer s3cret"), { cronSecret: "s3cret" });
    expect(skipped.status).toBe(200);
    expect(await skipped.json()).toMatchObject({ status: "skipped", code: "metrics_project_not_configured" });
  });
});
