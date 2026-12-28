import { getTableName, inArray, sql } from "drizzle-orm";

import { usageMetricKeys } from "@/server/console/usage-records";
import { CLOUD_USAGE_METRICS } from "@/server/console/cloud-agents/records";
import { db, schema } from "@/server/db";

import { METRICS_TIMEZONE, shiftDay } from "./compute";

// What each organization makes the platform spend, from what the Console
// already records: rows written to the log tables (the database's write and
// storage load), Pages traffic, stored bytes, and the spend some features
// already record. Nothing here is a bill: row counts and bytes are the shares
// used to split one. Rows with no organization belong to the platform.
// Spec: `.ravi/specs/console/usage-metrics/SPEC.md` (Organization cost).

/** Row key of what belongs to no organization. */
export const PLATFORM_ORG_KEY = "plataforma";
export const PLATFORM_ORG_NAME = "Plataforma (sem org)";

/** Log tables counted as written rows, by the time the row was written. */
export const COST_WRITE_SOURCES = [
  { key: "uso", label: "Medição de uso", table: "usage_events", at: "created_at" },
  { key: "auditoria", label: "Auditoria", table: "audit_events", at: "created_at" },
  { key: "traces", label: "Traces", table: "runtime_trace_events", at: "created_at" },
  { key: "bases", label: "Bases", table: "base_row_ledger", at: "created_at" },
  { key: "inbox", label: "Inbox", table: "agent_inbox_items", at: "created_at" },
  { key: "mcp", label: "MCP", table: "mcp_bridge_events", at: "occurred_at" },
  // By the schema reference, not by its name: the table is the managed runtime's, and a cut module's tables are named by their owner only.
  { key: "runtime", label: "Runtime gerenciado", table: getTableName(schema.managedRuntimeEvents), at: "created_at" },
] as const;

export type CostWriteSource = (typeof COST_WRITE_SOURCES)[number]["key"];
export const COST_WRITE_SOURCE_KEYS: readonly CostWriteSource[] = COST_WRITE_SOURCES.map((source) => source.key);

const PRIVATE_OPENS = "aberturas";

export type OrgDayCost = {
  /** Local date (`METRICS_TIMEZONE`), `YYYY-MM-DD`. */
  day: string;
  /** Organization uuid, or `PLATFORM_ORG_KEY`. */
  orgKey: string;
  orgName: string;
  rows: Record<CostWriteSource, number>;
  rowsTotal: number;
  /** Share of the day's written rows, 0..100. */
  rowsShare: number;
  pagesRequests: number;
  bytesServed: number;
  /** Private Pages files served: each one is a Console resolve with a session write and an audit row. */
  privateOpens: number;
  pageChatUsd: number;
  meetingsUsd: number;
  /** List cost of cloud agent runs, paid with the organization's own provider key. */
  cloudAgentsUsd: number;
};

export type OrgStorage = {
  orgKey: string;
  orgName: string;
  orgSlug: string;
  members: number;
  pagesBytes: number;
  mailBytes: number;
  knowledgeBytes: number;
};

function emptyRows(): Record<CostWriteSource, number> {
  return Object.fromEntries(COST_WRITE_SOURCE_KEYS.map((key) => [key, 0])) as Record<CostWriteSource, number>;
}

function percent(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0;
}

type CountRow = { organization_id: string | null; day: string; source: string; n: number | string };
type UsageRow = {
  organization_id: string;
  day: string;
  requests: number | string | null;
  bytes: number | string | null;
  chat_usd: number | string | null;
  meetings_usd: number | string | null;
  cloud_micros: number | string | null;
};

/**
 * One entry per organization and local day in [fromDay, toDay] with anything
 * written, served or spent. Every organization counts, test ones included:
 * they cost the same.
 */
export async function computeOrgDayCosts(input: { fromDay: string; toDay: string; timeZone?: string }): Promise<OrgDayCost[]> {
  const tz = input.timeZone ?? METRICS_TIMEZONE;
  const from = sql`((${input.fromDay})::date::timestamp at time zone ${tz})`;
  const to = sql`((${shiftDay(input.toDay, 1)})::date::timestamp at time zone ${tz})`;
  const dayOf = (column: string) => sql`to_char((${sql.raw(column)} at time zone ${tz})::date, 'YYYY-MM-DD')`;

  const counts = [
    ...COST_WRITE_SOURCES.map(
      (source) => sql`
        select organization_id, ${dayOf(source.at)} as day, ${source.key}::text as source, count(*) as n
        from ${sql.raw(source.table)}
        where ${sql.raw(source.at)} >= ${from} and ${sql.raw(source.at)} < ${to}
        group by 1, 2`,
    ),
    sql`
      select organization_id, ${dayOf("created_at")} as day, ${PRIVATE_OPENS}::text as source, count(*) as n
      from audit_events
      where action = 'pages.private_route.allowed' and created_at >= ${from} and created_at < ${to}
      group by 1, 2`,
  ];
  const [countRows, usageRows] = await Promise.all([
    db.execute(sql.join(counts, sql` union all `)),
    db.execute(sql`
      select organization_id, ${dayOf("occurred_at")} as day,
        sum(quantity) filter (where metric_key in (${usageMetricKeys.pagesRequestsPublic}, ${usageMetricKeys.pagesRequestsPrivate})) as requests,
        sum(quantity) filter (where metric_key = ${usageMetricKeys.pagesBytesServed}) as bytes,
        sum((measurements_json->>'estimatedCostUsd')::numeric)
          filter (where metric_key in (${usageMetricKeys.pagesChatSessions}, ${usageMetricKeys.pagesChatTextTurns})) as chat_usd,
        sum((measurements_json->>'estimatedCostUsd')::numeric) filter (where metric_key = ${usageMetricKeys.meetingsBots}) as meetings_usd,
        sum(quantity) filter (where metric_key = ${CLOUD_USAGE_METRICS.listCostUsdMicros}) as cloud_micros
      from usage_events
      where occurred_at >= ${from} and occurred_at < ${to}
      group by 1, 2
    `),
  ]);

  const entries = new Map<string, OrgDayCost>();
  const entry = (day: string, organizationId: string | null) => {
    const orgKey = organizationId ?? PLATFORM_ORG_KEY;
    const key = `${day}:${orgKey}`;
    let found = entries.get(key);
    if (!found) {
      found = {
        day,
        orgKey,
        orgName: orgKey === PLATFORM_ORG_KEY ? PLATFORM_ORG_NAME : orgKey,
        rows: emptyRows(),
        rowsTotal: 0,
        rowsShare: 0,
        pagesRequests: 0,
        bytesServed: 0,
        privateOpens: 0,
        pageChatUsd: 0,
        meetingsUsd: 0,
        cloudAgentsUsd: 0,
      };
      entries.set(key, found);
    }
    return found;
  };

  for (const row of countRows as unknown as CountRow[]) {
    const target = entry(row.day, row.organization_id);
    const n = Number(row.n);
    if (row.source === PRIVATE_OPENS) {
      target.privateOpens += n;
    } else if ((COST_WRITE_SOURCE_KEYS as readonly string[]).includes(row.source)) {
      target.rows[row.source as CostWriteSource] += n;
      target.rowsTotal += n;
    }
  }
  for (const row of usageRows as unknown as UsageRow[]) {
    const target = entry(row.day, row.organization_id);
    target.pagesRequests = Number(row.requests ?? 0);
    target.bytesServed = Number(row.bytes ?? 0);
    target.pageChatUsd = Number(row.chat_usd ?? 0);
    target.meetingsUsd = Number(row.meetings_usd ?? 0);
    target.cloudAgentsUsd = Number(row.cloud_micros ?? 0) / 1_000_000;
  }

  const dayTotals = new Map<string, number>();
  for (const item of entries.values()) dayTotals.set(item.day, (dayTotals.get(item.day) ?? 0) + item.rowsTotal);
  const names = await organizationNames([...new Set([...entries.values()].map((item) => item.orgKey))]);
  for (const item of entries.values()) {
    item.rowsShare = percent(item.rowsTotal, dayTotals.get(item.day) ?? 0);
    item.orgName = names.get(item.orgKey) ?? item.orgName;
  }
  return [...entries.values()].sort((a, b) => (a.day === b.day ? b.rowsTotal - a.rowsTotal : a.day < b.day ? 1 : -1));
}

async function organizationNames(orgKeys: string[]): Promise<Map<string, string>> {
  const ids = orgKeys.filter((key) => key !== PLATFORM_ORG_KEY);
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: schema.organizations.id, name: schema.organizations.name })
    .from(schema.organizations)
    .where(inArray(schema.organizations.id, ids));
  return new Map(rows.map((row) => [row.id, row.name]));
}

type StorageRow = {
  id: string;
  name: string;
  slug: string;
  members: number | string;
  pages_bytes: number | string;
  mail_bytes: number | string;
  knowledge_bytes: number | string;
};

/**
 * Bytes each organization keeps in object storage now, from the sizes the
 * Console recorded at write time: published Pages files (every version),
 * mail messages and attachments, and Knowledge documents.
 */
export async function computeOrgStorage(): Promise<OrgStorage[]> {
  const result = await db.execute(sql`
    with pages as (
      select p.organization_id, sum(a.size_bytes) as bytes
      from assets a
      join artifacts ar on ar.id = a.artifact_id
      join projects p on p.id = ar.project_id
      group by 1
    ),
    mail as (
      select organization_id, sum(bytes) as bytes from (
        select organization_id, coalesce(size_bytes, 0) as bytes from mail_messages
        union all
        select organization_id, coalesce(size_bytes, 0) from mail_attachments
      ) m group by 1
    ),
    knowledge as (
      select organization_id, sum(size_bytes) as bytes from knowledge_documents group by 1
    ),
    members as (
      select organization_id, count(*) as n from organization_memberships where status = 'active' group by 1
    )
    select o.id, o.name, o.slug,
      coalesce(members.n, 0) as members,
      coalesce(pages.bytes, 0) as pages_bytes,
      coalesce(mail.bytes, 0) as mail_bytes,
      coalesce(knowledge.bytes, 0) as knowledge_bytes
    from organizations o
    left join pages on pages.organization_id = o.id
    left join mail on mail.organization_id = o.id
    left join knowledge on knowledge.organization_id = o.id
    left join members on members.organization_id = o.id
  `);
  return (result as unknown as StorageRow[]).map((row) => ({
    orgKey: row.id,
    orgName: row.name,
    orgSlug: row.slug,
    members: Number(row.members),
    pagesBytes: Number(row.pages_bytes),
    mailBytes: Number(row.mail_bytes),
    knowledgeBytes: Number(row.knowledge_bytes),
  }));
}

export type OrgWindowTotals = {
  orgKey: string;
  orgName: string;
  rows: Record<CostWriteSource, number>;
  rowsTotal: number;
  pagesRequests: number;
  privateOpens: number;
  recordedUsd: number;
};

export type OrgCost = OrgWindowTotals & {
  orgSlug: string;
  members: number;
  pagesBytes: number;
  mailBytes: number;
  knowledgeBytes: number;
  storageBytes: number;
  /** Share of the window's written rows, 0..100. */
  rowsShare: number;
  /** Share of the stored bytes, 0..100. */
  storageShare: number;
  /** Label of the log table this organization wrote the most, or null with nothing written. */
  topSource: string | null;
};

/** Adds the days of a window up, per organization. */
export function sumOrgDays(days: readonly Pick<OrgDayCost, "orgKey" | "orgName" | "rows" | "rowsTotal" | "pagesRequests" | "privateOpens" | "pageChatUsd" | "meetingsUsd" | "cloudAgentsUsd">[]): OrgWindowTotals[] {
  const totals = new Map<string, OrgWindowTotals>();
  for (const day of days) {
    let total = totals.get(day.orgKey);
    if (!total) {
      total = { orgKey: day.orgKey, orgName: day.orgName, rows: emptyRows(), rowsTotal: 0, pagesRequests: 0, privateOpens: 0, recordedUsd: 0 };
      totals.set(day.orgKey, total);
    }
    for (const key of COST_WRITE_SOURCE_KEYS) total.rows[key] += day.rows[key] ?? 0;
    total.rowsTotal += day.rowsTotal;
    total.pagesRequests += day.pagesRequests;
    total.privateOpens += day.privateOpens;
    total.recordedUsd += day.pageChatUsd + day.meetingsUsd + day.cloudAgentsUsd;
  }
  return [...totals.values()];
}

/**
 * One entry per organization that stores or wrote anything in the window,
 * plus the platform when rows had no organization. Biggest writers first.
 */
export function buildOrgCosts(input: { totals: readonly OrgWindowTotals[]; storage: readonly OrgStorage[] }): OrgCost[] {
  const totals = new Map(input.totals.map((total) => [total.orgKey, total]));
  const storage = new Map(input.storage.map((item) => [item.orgKey, item]));
  const allRows = input.totals.reduce((sum, total) => sum + total.rowsTotal, 0);
  const allBytes = input.storage.reduce((sum, item) => sum + item.pagesBytes + item.mailBytes + item.knowledgeBytes, 0);
  const costs: OrgCost[] = [];
  for (const orgKey of new Set([...totals.keys(), ...storage.keys()])) {
    const total = totals.get(orgKey);
    const stored = storage.get(orgKey);
    const storageBytes = stored ? stored.pagesBytes + stored.mailBytes + stored.knowledgeBytes : 0;
    const rowsTotal = total?.rowsTotal ?? 0;
    if (rowsTotal === 0 && storageBytes === 0 && (total?.pagesRequests ?? 0) === 0 && (total?.recordedUsd ?? 0) === 0) continue;
    const rows = total?.rows ?? emptyRows();
    const top = COST_WRITE_SOURCES.reduce<{ label: string; n: number } | null>(
      (best, source) => (rows[source.key] > (best?.n ?? 0) ? { label: source.label, n: rows[source.key] } : best),
      null,
    );
    costs.push({
      orgKey,
      orgName: stored?.orgName ?? total?.orgName ?? orgKey,
      orgSlug: stored?.orgSlug ?? "",
      members: stored?.members ?? 0,
      pagesBytes: stored?.pagesBytes ?? 0,
      mailBytes: stored?.mailBytes ?? 0,
      knowledgeBytes: stored?.knowledgeBytes ?? 0,
      storageBytes,
      rows,
      rowsTotal,
      rowsShare: percent(rowsTotal, allRows),
      storageShare: percent(storageBytes, allBytes),
      topSource: top?.label ?? null,
      pagesRequests: total?.pagesRequests ?? 0,
      privateOpens: total?.privateOpens ?? 0,
      recordedUsd: total?.recordedUsd ?? 0,
    });
  }
  return costs.sort((a, b) => b.rowsTotal - a.rowsTotal || b.storageBytes - a.storageBytes);
}
