// The organization's cloud agents settings (F3): billing mode, monthly cap,
// daily event-run cap.
//
//   GET  settings                -> { settings: CloudOrgSettings }
//   POST settings                { billingMode?, monthlyCapUsd?, dailyEventRunsCap? } (owner/admin)
//
// Switching the billing mode changes the key provider objects belong to
// (`credentialId` "gateway" in credits mode), so each agent is redeployed with
// the right key on its next deploy or run. It is refused while runs are active:
// a run keeps the key it started with.

import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { db, schema } from "@/server/db";

import { assertAdminRole, assertCloudAgentsEnabled, type CloudContext, type ResolvedCloudDeps } from "./access";
import { reconcileOrgPause, orgMonthSpendMicros, parseCapUsdCents } from "./caps";
import type { CloudAgentsCliResult } from "./cli";
import { gatewayApiKey } from "./credential";
import { cloudError } from "./errors";
import { cloudFx } from "./money";
import { type CloudOrgSettingsRow, loadOrgSettings } from "./org-settings";
import { recordCloudAudit } from "./records";
import { CLOUD_ACTIVE_RUN_STATUSES, type CloudOrgSettings } from "./types";
import { roleAllows } from "@/server/console/authorization";

const updateSchema = z
  .object({
    billingMode: z.enum(["byok", "credits"]).optional(),
    monthlyCapUsd: z.number().nullable().optional(),
    dailyEventRunsCap: z.number().int().min(1).max(1000).optional(),
  })
  .strict();

export async function settingsRoutes(ctx: CloudContext, method: string, segments: readonly string[], body: unknown): Promise<CloudAgentsCliResult | null> {
  const [group, id] = segments;
  if (group !== "settings" || id) return null;
  if (method === "GET") return { kind: "json", status: 200, payload: { settings: await getCloudOrgSettings(ctx) } };
  if (method === "POST") return { kind: "json", status: 200, payload: { settings: await updateCloudOrgSettings(ctx, body) } };
  return null;
}

/** Any member with cloud agents access; the webhook URL only for owners and admins. */
export async function getCloudOrgSettings(ctx: CloudContext): Promise<CloudOrgSettings> {
  const deps = await assertCloudAgentsEnabled(ctx);
  const row = await loadOrgSettings(ctx.workspace.organization.id);
  return serializeSettings(ctx, deps, row);
}

export async function updateCloudOrgSettings(ctx: CloudContext, body: unknown): Promise<CloudOrgSettings> {
  const deps = await assertCloudAgentsEnabled(ctx);
  assertAdminRole(ctx.workspace, "change the organization's cloud agents settings");
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    throw cloudError("validation_failed", "Send any of { billingMode: \"byok\" | \"credits\", monthlyCapUsd: number | null, dailyEventRunsCap: 1-1000 }.");
  }
  const input = parsed.data;
  const organizationId = ctx.workspace.organization.id;
  const before = await loadOrgSettings(organizationId);
  const changes: Partial<CloudOrgSettingsRow> = {};
  if (input.monthlyCapUsd !== undefined) changes.monthlyCapUsdCents = parseCapUsdCents(input.monthlyCapUsd);
  if (input.dailyEventRunsCap !== undefined) changes.dailyEventRunsCap = input.dailyEventRunsCap;
  if (input.billingMode !== undefined && input.billingMode !== before.billingMode) {
    if (input.billingMode === "credits" && !creditsAvailable(deps.env)) {
      throw cloudError("cloud_agents_unconfigured", "Ravi credits are not available on this deployment yet; keep the organization's own key.");
    }
    const [active] = await db
      .select({ id: schema.cloudAgentRuns.id })
      .from(schema.cloudAgentRuns)
      .where(and(eq(schema.cloudAgentRuns.organizationId, organizationId), inArray(schema.cloudAgentRuns.status, [...CLOUD_ACTIVE_RUN_STATUSES])))
      .limit(1);
    if (active) {
      throw cloudError("validation_failed", "Runs are still active. Stop them or wait until they end, then switch the billing mode.", { runId: active.id });
    }
    changes.billingMode = input.billingMode;
  }
  if (Object.keys(changes).length === 0) return serializeSettings(ctx, deps, before);

  const now = deps.now();
  const [updated] = await db
    .update(schema.cloudAgentOrgSettings)
    .set({ ...changes, updatedByUserId: ctx.workspace.user.id, updatedAt: now })
    .where(eq(schema.cloudAgentOrgSettings.organizationId, organizationId))
    .returning();
  if (changes.monthlyCapUsdCents !== undefined) await reconcileOrgPause(organizationId, now);
  await recordCloudAudit({
    organizationId,
    projectId: null,
    actorType: ctx.surface === "cli" ? "cli" : "user",
    actorId: ctx.workspace.user.id,
    action: "cloud_agents.settings.updated",
    targetType: "cloud_agent_org_settings",
    targetId: organizationId,
    requestId: ctx.requestId,
    before: { billingMode: before.billingMode, monthlyCapUsdCents: before.monthlyCapUsdCents, dailyEventRunsCap: before.dailyEventRunsCap },
    after: {
      billingMode: updated?.billingMode ?? before.billingMode,
      monthlyCapUsdCents: updated?.monthlyCapUsdCents ?? null,
      dailyEventRunsCap: updated?.dailyEventRunsCap ?? before.dailyEventRunsCap,
    },
  });
  return serializeSettings(ctx, deps, await loadOrgSettings(organizationId));
}

/** Credits need Ravi's gateway key and an exchange rate on this deployment. */
export function creditsAvailable(env: NodeJS.ProcessEnv) {
  return gatewayApiKey(env) !== null && cloudFx(env) !== null;
}

async function serializeSettings(ctx: CloudContext, deps: ResolvedCloudDeps, row: CloudOrgSettingsRow): Promise<CloudOrgSettings> {
  const spent = await orgMonthSpendMicros(row.organizationId, deps.now());
  const admin = roleAllows(ctx.workspace.membership.role, "organization.cloud_agents.manage");
  return {
    billingMode: row.billingMode === "credits" ? "credits" : "byok",
    monthlyCapUsd: row.monthlyCapUsdCents === null ? null : row.monthlyCapUsdCents / 100,
    monthSpentUsd: Math.round(spent / 10_000) / 100,
    pausedAt: row.pausedAt?.toISOString() ?? null,
    pausedReason: row.pausedReason,
    dailyEventRunsCap: row.dailyEventRunsCap,
    webhook: {
      url: admin && row.webhookToken ? `${deps.consoleOrigin}/api/cloud-agents/webhooks/${row.webhookToken}` : null,
      configured: Boolean(row.webhookSecretEncrypted),
      lastEventAt: row.webhookLastEventAt?.toISOString() ?? null,
    },
    gatewayAvailable: creditsAvailable(deps.env),
  };
}
