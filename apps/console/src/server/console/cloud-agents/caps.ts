// Monthly caps that pause (F3), per agent and per organization, and the
// active-agent metric.
//
//   POST agents/<id>/cap         { monthlyCapUsd: number | null } (admin)
//
// Month spend is the list cost of the runs started this calendar month (UTC).
// A run start over a cap is refused; a finished run that takes the spend to
// the cap pauses the agent (or the organization) and tells the admins once.
// Running runs keep their own budget. Pauses clear on the 1st of the month or
// when an admin raises the cap.

import { and, eq, gte, isNotNull, lt, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { db, schema } from "@/server/db";

import { assertAdminRole, assertCloudAgentsEnabled, type CloudContext, type ResolvedCloudDeps } from "./access";
import { CloudDefinitionError, parseMonthlyCapUsd } from "@/server/console/library/definition";
import type { CloudAgentConfig, CloudAgentRow } from "./deploy";
import { loadAgentForCaller, serializeCloudAgentById } from "./deploy";
import { cloudError } from "./errors";
import type { CloudRunStartCheck, CloudTickInput } from "./extensions";
import type { CloudAgentsCliResult } from "./cli";
import type { CloudRunRow } from "./lifecycle";
import { runUrl } from "./lifecycle";
import { loadOrgSettings, monthKey, monthStartUtc, notifyCloudAdmins } from "./org-settings";
import { CLOUD_USAGE_METRICS, recordCloudAudit } from "./records";
import type { CloudAgent } from "./types";

/** One event per ready agent per month (`src/shared/billing/metrics.ts`, F0). */
export const CLOUD_ACTIVE_AGENTS_METRIC = CLOUD_USAGE_METRICS.activeAgents;
const ACTIVE_AGENT_EVENT = "cloud_agents.agent.active";
const ACTIVE_AGENTS_BATCH = 500;

const capBodySchema = z.object({ monthlyCapUsd: z.number().nullable() }).strict();

export async function capRoutes(
  ctx: CloudContext,
  method: string,
  segments: readonly string[],
  body: unknown,
): Promise<CloudAgentsCliResult | null> {
  const [group, id, action, ...rest] = segments;
  if (method === "POST" && group === "agents" && id && action === "cap" && rest.length === 0) {
    return { kind: "json", status: 200, payload: await setCloudAgentCap(ctx, id, body) };
  }
  return null;
}

/** An admin's monthly cap for one agent (null goes back to the definition's `monthlyCapUsd`). */
export async function setCloudAgentCap(ctx: CloudContext, agentId: string, body: unknown): Promise<{ agent: CloudAgent }> {
  const deps = await assertCloudAgentsEnabled(ctx);
  assertAdminRole(ctx.workspace, "set an agent's monthly cap");
  const parsed = capBodySchema.safeParse(body);
  if (!parsed.success) throw cloudError("validation_failed", "Send { monthlyCapUsd: number | null }.");
  const capCents = parseCapUsdCents(parsed.data.monthlyCapUsd);
  const row = await loadAgentForCaller(ctx, agentId, "write");
  if (row.status === "archived") throw cloudError("not_found", "Cloud agent not found.");
  const now = deps.now();
  const [updated] = await db
    .update(schema.cloudAgents)
    .set({ monthlyCapUsdCents: capCents, updatedAt: now })
    .where(eq(schema.cloudAgents.id, row.id))
    .returning();
  await reconcileAgentPause(updated ?? row, now);
  await recordCloudAudit({
    organizationId: row.organizationId,
    projectId: row.projectId,
    actorType: ctx.surface === "cli" ? "cli" : "user",
    actorId: ctx.workspace.user.id,
    action: "cloud_agents.agent.cap_set",
    targetType: "cloud_agent",
    targetId: row.id,
    requestId: ctx.requestId,
    before: { monthlyCapUsdCents: row.monthlyCapUsdCents },
    after: { monthlyCapUsdCents: capCents },
  });
  return { agent: await serializeCloudAgentById(row.id) };
}

/** US$ (the definition's `monthlyCapUsd` rule) to cents; null stays null. */
export function parseCapUsdCents(value: number | null): number | null {
  if (value === null) return null;
  try {
    return Math.round(parseMonthlyCapUsd(value) * 100);
  } catch (error) {
    if (error instanceof CloudDefinitionError) throw cloudError("validation_failed", error.message);
    throw error;
  }
}

/** The cap in force for an agent: the admin's override, else the definition's `monthlyCapUsd`. */
export function agentCapCents(agent: Pick<CloudAgentRow, "monthlyCapUsdCents" | "configJson">): number | null {
  if (agent.monthlyCapUsdCents !== null) return agent.monthlyCapUsdCents;
  const fromDefinition = (agent.configJson as Partial<CloudAgentConfig> | null)?.monthlyCapUsd;
  return typeof fromDefinition === "number" && fromDefinition > 0 ? Math.round(fromDefinition * 100) : null;
}

/** This month's list cost of the agent's runs, as a column of a select over `cloud_agents` (micros). */
export function agentMonthSpentMicrosSql() {
  return sql<number>`(
    select coalesce(sum(${schema.cloudAgentRuns.costUsdMicros}), 0) from ${schema.cloudAgentRuns}
    where ${schema.cloudAgentRuns.agentId} = ${schema.cloudAgents.id}
      and ${schema.cloudAgentRuns.startedAt} >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'
  )`.mapWith(Number);
}

export async function agentMonthSpendMicros(agentId: string, now: Date) {
  const [row] = await db
    .select({ micros: sql<string>`coalesce(sum(${schema.cloudAgentRuns.costUsdMicros}), 0)` })
    .from(schema.cloudAgentRuns)
    .where(and(eq(schema.cloudAgentRuns.agentId, agentId), gte(schema.cloudAgentRuns.startedAt, monthStartUtc(now))));
  return Number(row?.micros ?? 0);
}

export async function orgMonthSpendMicros(organizationId: string, now: Date) {
  const [row] = await db
    .select({ micros: sql<string>`coalesce(sum(${schema.cloudAgentRuns.costUsdMicros}), 0)` })
    .from(schema.cloudAgentRuns)
    .where(and(eq(schema.cloudAgentRuns.organizationId, organizationId), gte(schema.cloudAgentRuns.startedAt, monthStartUtc(now))));
  return Number(row?.micros ?? 0);
}

/** A pause from an earlier month is over, even before the tick clears it. */
function pausedThisMonth(pausedAt: Date | null, now: Date) {
  return pausedAt !== null && pausedAt.getTime() >= monthStartUtc(now).getTime();
}

const usd = (micros: number) => (micros / 1_000_000).toFixed(2);

/** `cloud_monthly_cap_reached` when the agent or the organization is paused or over its cap. */
export async function assertWithinCaps(check: CloudRunStartCheck): Promise<void> {
  const now = check.deps.now();
  const settings = await loadOrgSettings(check.project.organizationId);
  const orgCap = settings.monthlyCapUsdCents;
  if (pausedThisMonth(settings.pausedAt, now) || orgCap !== null) {
    const spent = await orgMonthSpendMicros(check.project.organizationId, now);
    if (pausedThisMonth(settings.pausedAt, now) || (orgCap !== null && spent >= orgCap * 10_000)) {
      throw cloudError(
        "cloud_monthly_cap_reached",
        `The organization reached its monthly cloud agents cap (US$ ${usd(spent)} of US$ ${orgCap === null ? "-" : (orgCap / 100).toFixed(2)} this month). An owner or admin raises it in the settings, or runs resume on the 1st.`,
        { scope: "organization", capUsd: orgCap === null ? null : orgCap / 100, monthSpentUsd: Number(usd(spent)) },
      );
    }
  }
  const agentCap = agentCapCents(check.agent);
  if (pausedThisMonth(check.agent.pausedAt, now) || agentCap !== null) {
    const spent = await agentMonthSpendMicros(check.agent.id, now);
    if (pausedThisMonth(check.agent.pausedAt, now) || (agentCap !== null && spent >= agentCap * 10_000)) {
      throw cloudError(
        "cloud_monthly_cap_reached",
        `${check.agent.name} reached its monthly cap (US$ ${usd(spent)} of US$ ${agentCap === null ? "-" : (agentCap / 100).toFixed(2)} this month). An owner or admin raises it (\`POST agents/<id>/cap\`), or runs resume on the 1st.`,
        { scope: "agent", agentId: check.agent.id, capUsd: agentCap === null ? null : agentCap / 100, monthSpentUsd: Number(usd(spent)) },
      );
    }
  }
}

/** Why a schedule or trigger skips this agent now (its or the organization's pause), else null. */
export async function capPauseReason(agent: Pick<CloudAgentRow, "organizationId" | "pausedAt" | "pausedReason">, now: Date) {
  if (pausedThisMonth(agent.pausedAt, now)) return agent.pausedReason ?? "The agent is paused by its monthly cap.";
  const settings = await loadOrgSettings(agent.organizationId);
  if (pausedThisMonth(settings.pausedAt, now)) return settings.pausedReason ?? "Cloud agents are paused by the organization's monthly cap.";
  return null;
}

/** After a run's cost changed: pauses the agent or organization that crossed its cap. Never throws. */
export async function checkCapsAfterRun(run: CloudRunRow, deps: ResolvedCloudDeps): Promise<void> {
  const now = deps.now();
  const [agent] = await db.select().from(schema.cloudAgents).where(eq(schema.cloudAgents.id, run.agentId)).limit(1);
  if (agent) {
    const cap = agentCapCents(agent);
    if (cap !== null && !pausedThisMonth(agent.pausedAt, now)) {
      const spent = await agentMonthSpendMicros(agent.id, now);
      if (spent >= cap * 10_000) {
        const reason = `The monthly cap of US$ ${(cap / 100).toFixed(2)} was reached (US$ ${usd(spent)} spent in ${monthKey(now)}).`;
        const [paused] = await db
          .update(schema.cloudAgents)
          .set({ pausedAt: now, pausedReason: reason, updatedAt: now })
          .where(and(eq(schema.cloudAgents.id, agent.id), sql`(${schema.cloudAgents.pausedAt} is null or ${schema.cloudAgents.pausedAt} < ${monthStartUtc(now).toISOString()}::timestamptz)`))
          .returning({ id: schema.cloudAgents.id });
        if (paused) {
          await auditPause(agent.organizationId, agent.projectId, "cloud_agent", agent.id, { capUsdCents: cap, spentMicros: spent, runId: run.id });
          await notifyCloudAdmins({
            organizationId: agent.organizationId,
            projectId: agent.projectId,
            eventType: "cloud_agents.cap.reached",
            title: `${agent.name} is paused: monthly cap reached`,
            summary: `${reason} Schedules and triggers skip it and new runs are refused until an owner or admin raises the cap, or until the 1st.`,
            sourceId: agent.id,
            dedupeKey: `cloud_agents:cap:agent:${agent.id}:${monthKey(now)}`,
            url: await runUrl(deps, run),
            payload: { scope: "agent", agentId: agent.id, runId: run.id, capUsd: cap / 100, monthSpentUsd: Number(usd(spent)), month: monthKey(now) },
            occurredAt: now,
          });
        }
      }
    }
  }

  const settings = await loadOrgSettings(run.organizationId);
  const orgCap = settings.monthlyCapUsdCents;
  if (orgCap === null || pausedThisMonth(settings.pausedAt, now)) return;
  const spent = await orgMonthSpendMicros(run.organizationId, now);
  if (spent < orgCap * 10_000) return;
  const reason = `The organization's monthly cap of US$ ${(orgCap / 100).toFixed(2)} was reached (US$ ${usd(spent)} spent in ${monthKey(now)}).`;
  const [paused] = await db
    .update(schema.cloudAgentOrgSettings)
    .set({ pausedAt: now, pausedReason: reason, updatedAt: now })
    .where(
      and(
        eq(schema.cloudAgentOrgSettings.organizationId, run.organizationId),
        sql`(${schema.cloudAgentOrgSettings.pausedAt} is null or ${schema.cloudAgentOrgSettings.pausedAt} < ${monthStartUtc(now).toISOString()}::timestamptz)`,
      ),
    )
    .returning({ organizationId: schema.cloudAgentOrgSettings.organizationId });
  if (!paused) return;
  await auditPause(run.organizationId, null, "cloud_agent_org_settings", run.organizationId, { capUsdCents: orgCap, spentMicros: spent, runId: run.id });
  await notifyCloudAdmins({
    organizationId: run.organizationId,
    projectId: null,
    eventType: "cloud_agents.cap.reached",
    title: "Cloud agents are paused: the organization's monthly cap was reached",
    summary: `${reason} Schedules and triggers skip every agent and new runs are refused until an owner or admin raises the cap, or until the 1st.`,
    sourceId: run.organizationId,
    dedupeKey: `cloud_agents:cap:org:${run.organizationId}:${monthKey(now)}`,
    url: await runUrl(deps, run),
    payload: { scope: "organization", runId: run.id, capUsd: orgCap / 100, monthSpentUsd: Number(usd(spent)), month: monthKey(now) },
    occurredAt: now,
  });
}

/**
 * After an admin changed an agent's cap: a cap above this month's spend (or
 * none) lifts the pause; a cap at or below it pauses the agent now.
 */
export async function reconcileAgentPause(agent: CloudAgentRow, now: Date) {
  const cap = agentCapCents(agent);
  const over = cap !== null && (await agentMonthSpendMicros(agent.id, now)) >= cap * 10_000;
  if (!over && agent.pausedAt) {
    await db.update(schema.cloudAgents).set({ pausedAt: null, pausedReason: null, updatedAt: now }).where(eq(schema.cloudAgents.id, agent.id));
  } else if (over && !pausedThisMonth(agent.pausedAt, now)) {
    await db
      .update(schema.cloudAgents)
      .set({ pausedAt: now, pausedReason: `The monthly cap of US$ ${(cap! / 100).toFixed(2)} is already spent this month.`, updatedAt: now })
      .where(eq(schema.cloudAgents.id, agent.id));
  }
}

/** The same for the organization's cap (`POST settings`). */
export async function reconcileOrgPause(organizationId: string, now: Date) {
  const settings = await loadOrgSettings(organizationId);
  const cap = settings.monthlyCapUsdCents;
  const over = cap !== null && (await orgMonthSpendMicros(organizationId, now)) >= cap * 10_000;
  if (!over && settings.pausedAt) {
    await db
      .update(schema.cloudAgentOrgSettings)
      .set({ pausedAt: null, pausedReason: null, updatedAt: now })
      .where(eq(schema.cloudAgentOrgSettings.organizationId, organizationId));
  } else if (over && !pausedThisMonth(settings.pausedAt, now)) {
    await db
      .update(schema.cloudAgentOrgSettings)
      .set({ pausedAt: now, pausedReason: `The organization's monthly cap of US$ ${(cap! / 100).toFixed(2)} is already spent this month.`, updatedAt: now })
      .where(eq(schema.cloudAgentOrgSettings.organizationId, organizationId));
  }
}

/**
 * Tick: clears pauses of earlier months and pauses whose cap no longer holds
 * (a definition redeployed with a higher `monthlyCapUsd`), then records one
 * `cloud_agents.active_agents` event per ready agent per month (idempotency key
 * `<agentId>:<YYYY-MM>`). Returns how many pauses cleared plus events recorded.
 */
export async function runCapsTick(input: CloudTickInput): Promise<number> {
  const now = input.deps.now();
  const monthStart = monthStartUtc(now);
  const month = monthKey(now);
  let changed = 0;

  const agentsCleared = await db
    .update(schema.cloudAgents)
    .set({ pausedAt: null, pausedReason: null, updatedAt: now })
    .where(and(isNotNull(schema.cloudAgents.pausedAt), lt(schema.cloudAgents.pausedAt, monthStart)))
    .returning({ id: schema.cloudAgents.id });
  const orgsCleared = await db
    .update(schema.cloudAgentOrgSettings)
    .set({ pausedAt: null, pausedReason: null, updatedAt: now })
    .where(and(isNotNull(schema.cloudAgentOrgSettings.pausedAt), lt(schema.cloudAgentOrgSettings.pausedAt, monthStart)))
    .returning({ organizationId: schema.cloudAgentOrgSettings.organizationId });
  changed += agentsCleared.length + orgsCleared.length;

  const stillPaused = await db
    .select()
    .from(schema.cloudAgents)
    .where(and(isNotNull(schema.cloudAgents.pausedAt), ne(schema.cloudAgents.status, "archived")))
    .limit(200);
  for (const agent of stillPaused) {
    if (input.late()) break;
    const cap = agentCapCents(agent);
    if (cap !== null && (await agentMonthSpendMicros(agent.id, now)) >= cap * 10_000) continue;
    await db.update(schema.cloudAgents).set({ pausedAt: null, pausedReason: null, updatedAt: now }).where(eq(schema.cloudAgents.id, agent.id));
    changed += 1;
  }

  if (input.late()) return changed;
  // Ready agents of this month without their event yet.
  const ready = await db
    .select({
      id: schema.cloudAgents.id,
      organizationId: schema.cloudAgents.organizationId,
      projectId: schema.cloudAgents.projectId,
      catalogEntryId: schema.cloudAgents.catalogEntryId,
    })
    .from(schema.cloudAgents)
    .where(
      and(
        eq(schema.cloudAgents.status, "ready"),
        sql`not exists (
          select 1 from ${schema.usageEvents}
          where ${schema.usageEvents.organizationId} = ${schema.cloudAgents.organizationId}
            and ${schema.usageEvents.eventType} = ${ACTIVE_AGENT_EVENT}
            and ${schema.usageEvents.idempotencyKey} = ${schema.cloudAgents.id}::text || ':' || ${month}
        )`,
      ),
    )
    .limit(ACTIVE_AGENTS_BATCH);
  if (ready.length === 0) return changed;
  const recorded = await db
    .insert(schema.usageEvents)
    .values(
      ready.map((agent) => ({
        organizationId: agent.organizationId,
        projectId: agent.projectId,
        source: "cloud_agents",
        eventType: ACTIVE_AGENT_EVENT,
        metricKey: CLOUD_ACTIVE_AGENTS_METRIC,
        quantity: "1",
        unit: "count",
        dimensionsJson: { service: "cloud_agents", agentId: agent.id, ...(agent.catalogEntryId ? { catalogEntryId: agent.catalogEntryId } : {}) },
        measurementsJson: { month },
        evidenceJson: { agentId: agent.id },
        metadataJson: {},
        idempotencyKey: activeAgentKey(agent.id, month),
        requestId: null,
        occurredAt: now,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: schema.usageEvents.id });
  return changed + recorded.length;
}

/** The idempotency key of an agent's active month. */
export function activeAgentKey(agentId: string, month: string) {
  return `${agentId}:${month}`;
}

async function auditPause(organizationId: string, projectId: string | null, targetType: string, targetId: string, metadata: Record<string, string | number>) {
  await recordCloudAudit({
    organizationId,
    projectId,
    actorType: "system",
    actorId: null,
    action: "cloud_agents.cap.paused",
    targetType,
    targetId,
    requestId: null,
    metadata,
  });
}
