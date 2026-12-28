import type { BaseProjectRecord } from "@/server/console/bases/repository";
import type { BaseRow } from "@/shared/bases/types";

import { localDay, shiftDay } from "./compute";
import {
  buildOrgCosts,
  computeOrgDayCosts,
  computeOrgStorage,
  COST_WRITE_SOURCE_KEYS,
  COST_WRITE_SOURCES,
  sumOrgDays,
  type CostWriteSource,
  type OrgCost,
  type OrgDayCost,
} from "./cost";
import { defaultSiteId, ensureBase, ensureView, metricsProjectScope, rowsByKey, upsertRows, type BaseDef } from "./sync";

// Writes the organization cost metrics into two Bases of the metrics project:
// one row per organization and day, and one row per organization with what it
// stores now and its totals for the window. The window totals are added up
// from the stored day rows, so a sync scans the log tables only for the days
// it refreshes.

/** Days the per-organization row adds up, and the first run's backfill. */
export const COST_WINDOW_DAYS = 30;
export const COST_REFRESH_DAYS = 2;

const ROW_PROPS: Record<CostWriteSource, string> = {
  uso: "linhas_uso",
  auditoria: "linhas_auditoria",
  traces: "linhas_traces",
  bases: "linhas_bases",
  inbox: "linhas_inbox",
  mcp: "linhas_mcp",
  runtime: "linhas_runtime",
};

export const ORG_DAYS_BASE: BaseDef = {
  slug: "custo-orgs-dias",
  name: "Custo por org e dia",
  description:
    "Uma linha por organização e dia (fuso America/Sao_Paulo), gravada pelo Console. Linhas gravadas nas tabelas de log são a carga de escrita e de armazenamento do banco; não são valor em dinheiro. Linhas sem organização ficam em Plataforma. Custos em USD são os que o produto já registra.",
  icon: "💸",
  keyProp: "chave",
  sort: { prop: "dia", dir: "desc" },
  hidden: ["chave", "org_id", "assinatura"],
  properties: [
    { key: "dia", name: "Dia", type: "date", required: true },
    { key: "org", name: "Org", type: "text" },
    { key: "linhas_total", name: "Linhas gravadas", type: "number", description: "Soma das tabelas de log abaixo." },
    { key: "parcela_escrita", name: "Parcela da escrita do dia (%)", type: "number" },
    { key: "linhas_uso", name: "Linhas de medição de uso", type: "number", description: "usage_events: 1 a 4 por arquivo servido pelo Pages, mais publicações, chat, reuniões e agentes." },
    { key: "linhas_auditoria", name: "Linhas de auditoria", type: "number", description: "audit_events." },
    { key: "linhas_traces", name: "Linhas de traces", type: "number", description: "runtime_trace_events enviados pelas instalações." },
    { key: "linhas_bases", name: "Linhas do histórico de Bases", type: "number", description: "base_row_ledger: uma por escrita de linha." },
    { key: "linhas_inbox", name: "Itens de inbox", type: "number", description: "agent_inbox_items." },
    { key: "linhas_mcp", name: "Chamadas MCP", type: "number", description: "mcp_bridge_events." },
    { key: "linhas_runtime", name: "Eventos do runtime gerenciado", type: "number", description: "managed_runtime_events." },
    { key: "req_pages", name: "Requisições do Pages", type: "number", description: "Arquivos servidos, públicos e privados." },
    { key: "mb_servidos", name: "MB servidos pelo Pages", type: "number" },
    { key: "aberturas_privadas", name: "Arquivos privados servidos", type: "number", description: "Cada um é uma consulta ao Console com escrita de sessão e de auditoria." },
    { key: "custo_chat_usd", name: "Page Chat (USD)", type: "number", description: "Custo estimado de voz e texto." },
    { key: "custo_reunioes_usd", name: "Reuniões (USD)", type: "number", description: "Custo estimado dos bots de gravação." },
    { key: "custo_cloud_agents_usd", name: "Cloud agents (USD)", type: "number", description: "Custo de lista, pago com a chave da própria organização." },
    { key: "org_id", name: "Id da org", type: "text" },
    { key: "chave", name: "Chave", type: "text", description: "Uso interno: dia e organização." },
    { key: "assinatura", name: "Assinatura", type: "text", description: "Uso interno: evita regravar a linha sem mudança." },
  ],
};

export const ORGS_BASE: BaseDef = {
  slug: "custo-orgs",
  name: "Custo por org",
  description:
    "Uma linha por organização que guarda ou gravou algo, gravada pelo Console. Armazenamento é o de agora; o resto soma os últimos 30 dias. As parcelas servem para ratear a fatura de banco e de armazenamento; Plataforma é o que não pertence a nenhuma organização.",
  icon: "🏢",
  keyProp: "org_id",
  sort: { prop: "parcela_escrita_30d", dir: "desc" },
  hidden: ["org_id", "assinatura"],
  properties: [
    { key: "org", name: "Org", type: "text", required: true },
    { key: "slug", name: "Slug", type: "text" },
    { key: "membros", name: "Membros ativos", type: "number" },
    { key: "parcela_escrita_30d", name: "Parcela da escrita em 30 dias (%)", type: "number" },
    { key: "linhas_30d", name: "Linhas gravadas em 30 dias", type: "number" },
    { key: "principal_fonte", name: "O que mais grava", type: "select", config: { options: COST_WRITE_SOURCES.map((source) => ({ name: source.label })) } },
    { key: "parcela_armazenamento", name: "Parcela do armazenamento (%)", type: "number" },
    { key: "armazenamento_mb", name: "Armazenamento (MB)", type: "number", description: "Pages, Mail e Knowledge somados, pelos tamanhos gravados na escrita." },
    { key: "pages_mb", name: "Pages (MB)", type: "number", description: "Arquivos publicados, todas as versões." },
    { key: "mail_mb", name: "Mail (MB)", type: "number" },
    { key: "knowledge_mb", name: "Knowledge (MB)", type: "number" },
    { key: "req_pages_30d", name: "Requisições do Pages em 30 dias", type: "number" },
    { key: "aberturas_privadas_30d", name: "Arquivos privados servidos em 30 dias", type: "number" },
    { key: "custo_registrado_30d_usd", name: "Custo registrado em 30 dias (USD)", type: "number", description: "Page Chat, reuniões e cloud agents." },
    { key: "org_id", name: "Id da org", type: "text" },
    { key: "assinatura", name: "Assinatura", type: "text", description: "Uso interno: evita regravar a linha sem mudança." },
  ],
};

const round = (value: number, digits: number) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
const megabytes = (bytes: number) => round(bytes / 1_000_000, 2);

export function orgDayKey(day: Pick<OrgDayCost, "day" | "orgKey">): string {
  return `${day.day}:${day.orgKey}`;
}

export function orgDayValues(day: OrgDayCost): Record<string, unknown> {
  return {
    chave: orgDayKey(day),
    dia: day.day,
    org: day.orgName.slice(0, 200),
    linhas_total: day.rowsTotal,
    parcela_escrita: day.rowsShare,
    ...Object.fromEntries(COST_WRITE_SOURCE_KEYS.map((key) => [ROW_PROPS[key], day.rows[key]])),
    req_pages: day.pagesRequests,
    mb_servidos: megabytes(day.bytesServed),
    aberturas_privadas: day.privateOpens,
    custo_chat_usd: round(day.pageChatUsd, 4),
    custo_reunioes_usd: round(day.meetingsUsd, 4),
    custo_cloud_agents_usd: round(day.cloudAgentsUsd, 4),
    org_id: day.orgKey,
  };
}

export function orgValues(org: OrgCost): Record<string, unknown> {
  return {
    org: org.orgName.slice(0, 200),
    slug: org.orgSlug,
    membros: org.members,
    parcela_escrita_30d: org.rowsShare,
    linhas_30d: org.rowsTotal,
    principal_fonte: org.topSource,
    parcela_armazenamento: org.storageShare,
    armazenamento_mb: megabytes(org.storageBytes),
    pages_mb: megabytes(org.pagesBytes),
    mail_mb: megabytes(org.mailBytes),
    knowledge_mb: megabytes(org.knowledgeBytes),
    req_pages_30d: org.pagesRequests,
    aberturas_privadas_30d: org.privateOpens,
    custo_registrado_30d_usd: round(org.recordedUsd, 4),
    org_id: org.orgKey,
  };
}

const zeroRows = () => Object.fromEntries(COST_WRITE_SOURCE_KEYS.map((key) => [key, 0])) as Record<CostWriteSource, number>;
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** A stored day row back as the numbers the window totals need. */
function storedDay(row: BaseRow): Parameters<typeof sumOrgDays>[0][number] | null {
  const values = row.values as Record<string, unknown>;
  if (typeof values.org_id !== "string") return null;
  return {
    orgKey: values.org_id,
    orgName: typeof values.org === "string" ? values.org : values.org_id,
    rows: Object.fromEntries(COST_WRITE_SOURCE_KEYS.map((key) => [key, num(values[ROW_PROPS[key]])])) as Record<CostWriteSource, number>,
    rowsTotal: num(values.linhas_total),
    pagesRequests: num(values.req_pages),
    privateOpens: num(values.aberturas_privadas),
    pageChatUsd: num(values.custo_chat_usd),
    meetingsUsd: num(values.custo_reunioes_usd),
    cloudAgentsUsd: num(values.custo_cloud_agents_usd),
  };
}

export type OrgCostSyncResult = {
  days: { baseId: string; viewId: string; created: number; updated: number; from: string; to: string };
  orgs: { baseId: string; viewId: string; created: number; updated: number };
};

export async function syncOrgCostMetrics(input: { project: BaseProjectRecord; now: Date; requestId: string }): Promise<OrgCostSyncResult> {
  const projectScope = await metricsProjectScope(input);
  const siteId = await defaultSiteId(input.project.id);
  const daysScope = await ensureBase(projectScope, ORG_DAYS_BASE);
  const daysViewId = await ensureView(daysScope, ORG_DAYS_BASE, siteId);
  const orgsScope = await ensureBase(projectScope, ORGS_BASE);
  const orgsViewId = await ensureView(orgsScope, ORGS_BASE, siteId);

  const today = localDay(input.now);
  const windowFrom = shiftDay(today, -(COST_WINDOW_DAYS - 1));
  const stored = await rowsByKey(daysScope, ORG_DAYS_BASE.keyProp, { prop: "dia", op: "on_or_after", value: windowFrom });
  const from = stored.size === 0 ? windowFrom : shiftDay(today, -(COST_REFRESH_DAYS - 1));
  const fresh = await computeOrgDayCosts({ fromDay: from, toDay: today });
  const dayWrites = await upsertRows(daysScope, ORG_DAYS_BASE, stored, fresh.map(orgDayValues), input.requestId);

  // The window: what was just computed, plus the stored rows of the days not recomputed.
  const freshKeys = new Set(fresh.map(orgDayKey));
  const older = [...stored.entries()].flatMap(([key, row]) => {
    const day = freshKeys.has(key) ? null : storedDay(row);
    return day ? [day] : [];
  });
  const orgs = buildOrgCosts({ totals: sumOrgDays([...fresh, ...older]), storage: await computeOrgStorage() });
  const storedOrgs = await rowsByKey(orgsScope, ORGS_BASE.keyProp);
  const wanted = orgs.map(orgValues);
  // An organization that left the window and stores nothing goes to zero instead of keeping its last numbers.
  const present = new Set(orgs.map((org) => org.orgKey));
  for (const [orgKey, row] of storedOrgs) {
    if (present.has(orgKey)) continue;
    const values = row.values as Record<string, unknown>;
    wanted.push(
      orgValues({
        orgKey,
        orgName: String(values.org ?? orgKey),
        orgSlug: typeof values.slug === "string" ? values.slug : "",
        members: 0,
        pagesBytes: 0,
        mailBytes: 0,
        knowledgeBytes: 0,
        storageBytes: 0,
        rows: zeroRows(),
        rowsTotal: 0,
        rowsShare: 0,
        storageShare: 0,
        topSource: null,
        pagesRequests: 0,
        privateOpens: 0,
        recordedUsd: 0,
      }),
    );
  }
  const orgWrites = await upsertRows(orgsScope, ORGS_BASE, storedOrgs, wanted, input.requestId);

  return {
    days: { baseId: daysScope.base.id, viewId: daysViewId, ...dayWrites, from, to: today },
    orgs: { baseId: orgsScope.base.id, viewId: orgsViewId, ...orgWrites },
  };
}
