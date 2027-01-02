// Provider webhooks (F0): the organization's endpoint token, the signing
// secret an admin stores, and the verified delivery that syncs a run at once.
//
//   GET  credential/webhook          -> { webhook: { url, configured, lastEventAt } }
//   POST credential/webhook          { secret } (admin)
//   POST credential/webhook/remove   (admin)
//
// The public endpoint is `POST /api/cloud-agents/webhooks/<token>`. The token
// only finds the organization; every delivery is verified with the stored
// secret before anything is read from it. The tick keeps syncing every active
// run, less often for an organization whose webhook delivers.

import { randomBytes } from "node:crypto";

import { and, eq, gt, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { after } from "next/server";
import { z } from "zod";

import { db, schema } from "@/server/db";

import { assertAdminRole, assertCloudAgentsEnabled, type CloudContext, type CloudDeps, resolveCloudDeps, type ResolvedCloudDeps } from "./access";
import { organizationProvider } from "./credential";
import { cloudError, isCloudAgentsError } from "./errors";
import type { CloudRoute } from "./extensions";
import { type CloudProviderLimits, CloudProviderError } from "./providers/types";
import { recordCloudAudit } from "./records";
import { syncCloudRun } from "./sync";
import type { CloudOrgSettings } from "./types";
import { roleAllows } from "@/server/console/authorization";

export type CloudWebhookInfo = CloudOrgSettings["webhook"];

export const CLOUD_WEBHOOK_PATH = "/api/cloud-agents/webhooks";
/** A webhook that delivered within this window counts as live: the tick then syncs that organization less often. */
export const CLOUD_WEBHOOK_FRESH_MS = 30 * 60_000;
/** How often the tick still syncs an active run of an organization with a live webhook. */
export const CLOUD_WEBHOOK_TICK_SYNC_MS = 5 * 60_000;
export const CLOUD_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;
/** Provider calls of a webhook's sync: short and without retries; the tick retries what fails. */
const WEBHOOK_PROVIDER_LIMITS: CloudProviderLimits = { timeoutMs: 10_000, maxRetries: 0 };
/** 32 random bytes, base64url. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SECRET_PATTERN = /^whsec_[A-Za-z0-9+/=_-]{16,400}$/;

const secretBodySchema = z.object({ secret: z.string().trim().min(1).max(500) }).strict();

/** A function declaration, so `product-hooks.ts` can list it whichever module loads first. */
export async function webhookRoutes(...[ctx, method, segments, body]: Parameters<CloudRoute>): ReturnType<CloudRoute> {
  const [group, id, action, ...rest] = segments;
  if (group !== "credential" || id !== "webhook" || rest.length > 0) return null;
  const json = (webhook: CloudWebhookInfo) => ({ kind: "json" as const, status: 200, payload: { webhook } });
  if (!action && method === "GET") return json(await getCloudWebhook(ctx));
  if (!action && method === "POST") return json(await setCloudWebhookSecret(ctx, body));
  if (action === "remove" && method === "POST") return json(await removeCloudWebhookSecret(ctx));
  return null;
}

/**
 * The webhook's state for any member; the URL (which carries the token) only
 * for owners and admins, who are the ones to paste it in the provider console.
 * Reading it creates the token on first use.
 */
export async function getCloudWebhook(ctx: CloudContext): Promise<CloudWebhookInfo> {
  const deps = await assertCloudAgentsEnabled(ctx);
  const organizationId = ctx.workspace.organization.id;
  if (!roleAllows(ctx.workspace.membership.role, "organization.cloud_agents.manage")) return webhookInfo(deps, await webhookSettings(organizationId), false);
  return webhookInfo(deps, await ensureWebhookToken(organizationId, ctx.workspace.user.id, deps.now()), true);
}

/** Stores the provider's `whsec_` signing secret, encrypted; it is never returned. */
export async function setCloudWebhookSecret(ctx: CloudContext, body: unknown): Promise<CloudWebhookInfo> {
  const deps = await assertCloudAgentsEnabled(ctx);
  assertAdminRole(ctx.workspace, "set the provider webhook secret");
  const parsed = secretBodySchema.safeParse(body);
  if (!parsed.success) throw cloudError("validation_failed", "Send { secret }: the webhook signing secret (whsec_...).");
  if (!SECRET_PATTERN.test(parsed.data.secret)) {
    throw cloudError("validation_failed", "That does not look like a webhook signing secret (whsec_...).");
  }
  const organizationId = ctx.workspace.organization.id;
  const now = deps.now();
  await ensureWebhookToken(organizationId, ctx.workspace.user.id, now);
  const [saved] = await db
    .update(schema.cloudAgentOrgSettings)
    .set({
      webhookSecretEncrypted: deps.codec.encrypt(parsed.data.secret, webhookSecretScope(organizationId)),
      updatedByUserId: ctx.workspace.user.id,
      updatedAt: now,
    })
    .where(eq(schema.cloudAgentOrgSettings.organizationId, organizationId))
    .returning();
  await auditWebhook(ctx, "cloud_agents.webhook.secret_set");
  return webhookInfo(deps, saved ?? null, true);
}

/** Forgets the secret: deliveries are refused and the tick syncs every pass again. The URL stays. */
export async function removeCloudWebhookSecret(ctx: CloudContext): Promise<CloudWebhookInfo> {
  const deps = await assertCloudAgentsEnabled(ctx);
  assertAdminRole(ctx.workspace, "remove the provider webhook secret");
  const organizationId = ctx.workspace.organization.id;
  const [saved] = await db
    .update(schema.cloudAgentOrgSettings)
    .set({ webhookSecretEncrypted: null, webhookLastEventAt: null, updatedByUserId: ctx.workspace.user.id, updatedAt: deps.now() })
    .where(and(eq(schema.cloudAgentOrgSettings.organizationId, organizationId), isNotNull(schema.cloudAgentOrgSettings.webhookSecretEncrypted)))
    .returning();
  if (saved) await auditWebhook(ctx, "cloud_agents.webhook.secret_removed");
  return webhookInfo(deps, saved ?? (await webhookSettings(organizationId)), true);
}

/** Whether the organization's webhook delivered within the last 30 minutes (the tick then syncs less often). */
export async function webhookRecentlySeen(organizationId: string, now: Date): Promise<boolean> {
  const [row] = await db
    .select({ organizationId: schema.cloudAgentOrgSettings.organizationId })
    .from(schema.cloudAgentOrgSettings)
    .where(and(eq(schema.cloudAgentOrgSettings.organizationId, organizationId), webhookLiveWhere(now)))
    .limit(1);
  return Boolean(row);
}

/** `webhookRecentlySeen` as SQL over the settings row; correlate it with `organization_id` to use it in another query. */
export function webhookLiveWhere(now: Date): SQL {
  return and(
    isNotNull(schema.cloudAgentOrgSettings.webhookSecretEncrypted),
    gt(schema.cloudAgentOrgSettings.webhookLastEventAt, new Date(now.getTime() - CLOUD_WEBHOOK_FRESH_MS)),
  )!;
}

/** True when the run's organization has a live webhook; a column for queries on `cloud_agent_runs`. */
export function runOrganizationWebhookLive(now: Date) {
  return sql<boolean>`exists (select 1 from ${schema.cloudAgentOrgSettings} where ${schema.cloudAgentOrgSettings.organizationId} = ${schema.cloudAgentRuns.organizationId} and ${webhookLiveWhere(now)})`;
}

// ---------------------------------------------------------------------------
// The public endpoint

export type CloudWebhookDeliveryInput = {
  token: string;
  rawBody: string;
  /** Lowercase header names. */
  headers: Record<string, string>;
  requestId: string;
};

export type CloudWebhookDeliveryResult = {
  /** 204 for every verified delivery, handled or ignored. */
  status: 204;
  outcome: "synced" | "duplicate" | "unknown_session" | "ignored";
  runId: string | null;
};

export type CloudWebhookDeliveryDeps = CloudDeps & {
  /** Runs the sync after the response (`after()` in a request); tests run it themselves. */
  runLater?: (task: () => Promise<void>) => void;
};

/**
 * One delivery: find the organization by token, verify the signature with its
 * secret, dedupe on the event id, and sync the run of a `session.*` event of a
 * known provider session after answering. Throws `not_found` for a token
 * without a secret and `cloud_webhook_invalid` for a bad signature; nothing is
 * read from an unverified body.
 */
export async function handleCloudWebhookDelivery(
  input: CloudWebhookDeliveryInput,
  options: CloudWebhookDeliveryDeps = {},
): Promise<CloudWebhookDeliveryResult> {
  const { runLater = runAfterResponse, ...cloudDeps } = options;
  if (!TOKEN_PATTERN.test(input.token)) throw cloudError("not_found", "No webhook is configured at this address.");
  const [settings] = await db
    .select()
    .from(schema.cloudAgentOrgSettings)
    .where(eq(schema.cloudAgentOrgSettings.webhookToken, input.token))
    .limit(1);
  if (!settings?.webhookSecretEncrypted) throw cloudError("not_found", "No webhook is configured at this address.");
  const organizationId = settings.organizationId;
  const deps = resolveCloudDeps({ ...cloudDeps, providerLimits: cloudDeps.providerLimits ?? WEBHOOK_PROVIDER_LIMITS });
  const secret = deps.codec.decrypt(settings.webhookSecretEncrypted, webhookSecretScope(organizationId));

  let provider;
  try {
    provider = (await organizationProvider(organizationId, deps)).provider;
  } catch (error) {
    // Without a usable key no run of this organization syncs: nothing to do with the delivery.
    if (isCloudAgentsError(error, "cloud_credential_missing") || isCloudAgentsError(error, "cloud_credential_invalid")) {
      return { status: 204, outcome: "ignored", runId: null };
    }
    throw error;
  }
  let event: { id: string; type: string; resourceId: string | null };
  try {
    // Never through `callProvider`: a bad signature must not mark the organization's key invalid.
    event = await provider.verifyWebhook({ rawBody: input.rawBody, headers: input.headers, secret });
  } catch (error) {
    if (error instanceof CloudProviderError) throw cloudError("cloud_webhook_invalid", "The webhook signature is invalid.");
    throw error;
  }

  const now = deps.now();
  const [fresh] = await db
    .insert(schema.cloudAgentWebhookEvents)
    .values({ organizationId, eventId: event.id.slice(0, 200), eventType: event.type.slice(0, 200), resourceId: event.resourceId?.slice(0, 200) ?? null })
    .onConflictDoNothing()
    .returning({ id: schema.cloudAgentWebhookEvents.id });
  await db
    .update(schema.cloudAgentOrgSettings)
    .set({ webhookLastEventAt: now })
    .where(eq(schema.cloudAgentOrgSettings.organizationId, organizationId));
  if (!fresh) return { status: 204, outcome: "duplicate", runId: null };
  if (!event.type.startsWith("session.") || !event.resourceId) return { status: 204, outcome: "ignored", runId: null };

  const [run] = await db
    .select({ id: schema.cloudAgentRuns.id })
    .from(schema.cloudAgentRuns)
    .where(and(eq(schema.cloudAgentRuns.organizationId, organizationId), eq(schema.cloudAgentRuns.providerSessionId, event.resourceId)))
    .limit(1);
  if (!run) return { status: 204, outcome: "unknown_session", runId: null };
  runLater(async () => {
    await syncCloudRun(run.id, deps, { minAgeMs: 0 });
  });
  return { status: 204, outcome: "synced", runId: run.id };
}

function runAfterResponse(task: () => Promise<void>) {
  const guarded = async () => {
    try {
      await task();
    } catch (error) {
      // The tick syncs the run on its next pass.
      console.error("cloud agents webhook sync failed", { message: error instanceof Error ? error.message : "unknown" });
    }
  };
  try {
    after(guarded);
  } catch {
    // Outside a request scope after() throws: run detached instead.
    void guarded();
  }
}

// ---------------------------------------------------------------------------
// Settings row

type SettingsRow = typeof schema.cloudAgentOrgSettings.$inferSelect;

/**
 * The secret is encrypted with the cloud codec under the `credential` purpose,
 * bound to a record id no credential row can have, so neither value decrypts
 * in the other's place.
 */
function webhookSecretScope(organizationId: string) {
  return { organizationId, purpose: "credential" as const, recordId: `webhook:${organizationId}` };
}

async function webhookSettings(organizationId: string): Promise<SettingsRow | null> {
  const [row] = await db.select().from(schema.cloudAgentOrgSettings).where(eq(schema.cloudAgentOrgSettings.organizationId, organizationId)).limit(1);
  return row ?? null;
}

/** The settings row with a webhook token, created on first use; an existing token never changes. */
async function ensureWebhookToken(organizationId: string, userId: string, now: Date): Promise<SettingsRow | null> {
  const token = randomBytes(32).toString("base64url");
  await db
    .insert(schema.cloudAgentOrgSettings)
    .values({ organizationId, webhookToken: token, updatedByUserId: userId })
    .onConflictDoUpdate({
      target: schema.cloudAgentOrgSettings.organizationId,
      set: { webhookToken: token, updatedAt: now },
      setWhere: isNull(schema.cloudAgentOrgSettings.webhookToken),
    });
  return webhookSettings(organizationId);
}

function webhookInfo(deps: Pick<ResolvedCloudDeps, "consoleOrigin">, row: SettingsRow | null, reveal: boolean): CloudWebhookInfo {
  return {
    url: reveal && row?.webhookToken ? `${deps.consoleOrigin}${CLOUD_WEBHOOK_PATH}/${row.webhookToken}` : null,
    configured: Boolean(row?.webhookSecretEncrypted),
    lastEventAt: row?.webhookSecretEncrypted ? (row.webhookLastEventAt?.toISOString() ?? null) : null,
  };
}

async function auditWebhook(ctx: CloudContext, action: string) {
  await recordCloudAudit({
    organizationId: ctx.workspace.organization.id,
    projectId: null,
    actorType: ctx.surface === "cli" ? "cli" : "user",
    actorId: ctx.workspace.user.id,
    action,
    targetType: "cloud_agent_org_settings",
    targetId: ctx.workspace.organization.id,
    requestId: ctx.requestId,
  });
}
