// The Ravi provider at the organization level (F4 prototype behind
// `RAVI_CLOUD_PROVIDER_RAVI=1`): the organization's E2B key
// (`cloud_agent_credentials` provider `e2b`, verified, encrypted, never
// echoed), the provider an agent with `cloud.provider: "ravi"` runs on (the E2B
// key plus the organization's model key), and the provider registry the CLI
// and the Console show, OpenAI listed as planned.

import { randomUUID } from "node:crypto";

import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";

import { db, schema } from "@/server/db";

import { assertAdminRole, assertCloudAgentsEnabled, type CloudContext, type ResolvedCloudDeps } from "./access";
import { orgBillingMode } from "./credential";
import { CloudAgentsError, cloudError } from "./errors";
import { ANTHROPIC_CAPABILITIES } from "./providers/anthropic";
import { RAVI_CAPABILITIES, RAVI_PROVIDER_FLAG, raviProviderEnabled } from "./providers/ravi";
import { type CloudAgentProvider, type CloudProviderCapabilities, CloudProviderError } from "./providers/types";
import { recordCloudAudit } from "./records";
import type { CloudBillingMode } from "./types";

const E2B = "e2b";
const E2B_KEY_PATTERN = /^e2b_[A-Za-z0-9_-]{16,200}$/;

export type CloudProviderEntry = {
  name: "anthropic" | "ravi" | "openai";
  title: string;
  /** `prototype`: behind its flag and on here; `disabled`: built but off here; `planned`: not built. */
  status: "available" | "prototype" | "disabled" | "planned";
  /** The organization has the keys this provider needs. */
  configured: boolean;
  capabilities: CloudProviderCapabilities | null;
  note: string | null;
};

export type CloudE2bCredential = {
  provider: "e2b";
  configured: boolean;
  keyHint: string | null;
  status: "active" | "invalid" | "missing";
  verifiedAt: string | null;
};

const setE2bSchema = z
  .object({ provider: z.literal(E2B).optional(), apiKey: z.string().trim().min(1).max(400) })
  .strict();

/** `cloud_agent_provider_unsupported` unless the prototype's flag is on. */
export function assertRaviProviderFlag(env: NodeJS.ProcessEnv) {
  if (!raviProviderEnabled(env)) {
    throw cloudError(
      "cloud_agent_provider_unsupported",
      `The Ravi provider (cloud.provider "ravi", E2B) is a prototype that is off here (${RAVI_PROVIDER_FLAG}=1 turns it on). Use the anthropic provider.`,
    );
  }
}

/**
 * The Ravi provider for an organization: the flag, the model key (the
 * organization's Anthropic key) and, unless `requireE2b` is false (readers of
 * existing sessions), the E2B key.
 */
export async function raviOrganizationProvider(
  organizationId: string,
  deps: ResolvedCloudDeps,
  options: { requireE2b?: boolean; mode?: CloudBillingMode } = {},
): Promise<{ provider: CloudAgentProvider; credentialId: string }> {
  assertRaviProviderFlag(deps.env);
  // The sandbox runs Claude with the model key and its tools can read their environment:
  // only the organization's own key may go there, never Ravi's gateway key (credits mode).
  if ((options.mode ?? (await orgBillingMode(organizationId))) === "credits") {
    throw cloudError(
      "cloud_agent_provider_unsupported",
      "The Ravi provider runs on the organization's own Anthropic key: an owner or admin switches billing back to it to use this agent.",
      { reason: "credits" },
    );
  }
  const model = await credentialRow(organizationId, "anthropic");
  if (!model?.secretEncrypted) {
    throw cloudError("cloud_credential_missing", "Set the organization's Anthropic API key first: the Ravi provider runs Claude with it.");
  }
  if (model.status === "invalid") {
    throw cloudError("cloud_credential_invalid", "Anthropic rejected the organization's API key. An owner or admin sets a new one.");
  }
  const modelApiKey = deps.codec.decrypt(model.secretEncrypted, { organizationId, purpose: "credential", recordId: model.id });
  const credentialId = model.id;
  const e2b = await credentialRow(organizationId, E2B);
  if (options.requireE2b !== false && (!e2b?.secretEncrypted || e2b.status !== "active")) {
    throw cloudError("cloud_credential_missing", "Set the organization's E2B key first (Console settings, or POST providers/e2b).");
  }
  const e2bApiKey =
    e2b?.secretEncrypted && e2b.status === "active"
      ? deps.codec.decrypt(e2b.secretEncrypted, { organizationId, purpose: "credential", recordId: e2b.id })
      : "";
  const provider = deps.providerFactory({
    provider: "ravi",
    apiKey: modelApiKey,
    limits: deps.providerLimits,
    extra: { organizationId, e2bApiKey, callbackBaseUrl: deps.consoleOrigin },
  });
  return { provider, credentialId };
}

/** Run start for an agent on the Ravi provider: the flag and both keys, before any row. */
export async function assertRaviProviderAvailable(organizationId: string, deps: ResolvedCloudDeps) {
  await raviOrganizationProvider(organizationId, deps);
}

export async function getE2bCredential(ctx: CloudContext): Promise<CloudE2bCredential> {
  await assertCloudAgentsEnabled(ctx);
  return serializeE2b(await credentialRow(ctx.workspace.organization.id, E2B));
}

/** Owners and admins set the organization's E2B key; it is verified with E2B before it is stored. */
export async function setE2bCredential(ctx: CloudContext, body: unknown): Promise<CloudE2bCredential> {
  const deps = await assertCloudAgentsEnabled(ctx);
  assertAdminRole(ctx.workspace, "manage the organization's E2B key");
  assertRaviProviderFlag(deps.env);
  const parsed = setE2bSchema.safeParse(body);
  if (!parsed.success) throw cloudError("validation_failed", "Send { apiKey } (the organization's E2B API key, e2b_...).");
  const apiKey = parsed.data.apiKey;
  if (!E2B_KEY_PATTERN.test(apiKey)) throw cloudError("validation_failed", "That does not look like an E2B API key (e2b_...).");
  const organizationId = ctx.workspace.organization.id;
  try {
    await deps
      .providerFactory({
        provider: "ravi",
        apiKey: "",
        limits: deps.providerLimits,
        extra: { organizationId, e2bApiKey: apiKey, callbackBaseUrl: deps.consoleOrigin },
      })
      .verifyKey();
  } catch (error) {
    if (error instanceof CloudProviderError && error.kind === "auth") {
      throw new CloudAgentsError("cloud_credential_invalid", "E2B rejected this key. Nothing was stored.", undefined, 400);
    }
    throw cloudError("provider_error", error instanceof Error ? `E2B: ${error.message}`.slice(0, 300) : "E2B did not answer.");
  }
  const now = deps.now();
  const id = randomUUID();
  const keyHint = apiKey.slice(-4);
  const saved = await db.transaction(async (tx) => {
    await tx
      .update(schema.cloudAgentCredentials)
      .set({ status: "revoked", secretEncrypted: null, updatedByUserId: ctx.workspace.user.id, updatedAt: now })
      .where(
        and(
          eq(schema.cloudAgentCredentials.organizationId, organizationId),
          eq(schema.cloudAgentCredentials.provider, E2B),
          ne(schema.cloudAgentCredentials.status, "revoked"),
        ),
      );
    const [row] = await tx
      .insert(schema.cloudAgentCredentials)
      .values({
        id,
        organizationId,
        provider: E2B,
        secretEncrypted: deps.codec.encrypt(apiKey, { organizationId, purpose: "credential", recordId: id }),
        keyHint,
        status: "active",
        verifiedAt: now,
        createdByUserId: ctx.workspace.user.id,
        updatedByUserId: ctx.workspace.user.id,
      })
      .returning();
    return row!;
  });
  await recordCloudAudit({
    organizationId,
    projectId: null,
    actorType: ctx.surface === "cli" ? "cli" : "user",
    actorId: ctx.workspace.user.id,
    action: "cloud_agents.credential.set",
    targetType: "cloud_agent_credential",
    targetId: saved.id,
    requestId: ctx.requestId,
    after: { provider: E2B, keyHint },
  });
  return serializeE2b(saved);
}

export async function removeE2bCredential(ctx: CloudContext): Promise<CloudE2bCredential> {
  const deps = await assertCloudAgentsEnabled(ctx);
  assertAdminRole(ctx.workspace, "manage the organization's E2B key");
  const organizationId = ctx.workspace.organization.id;
  const revoked = await db
    .update(schema.cloudAgentCredentials)
    .set({ status: "revoked", secretEncrypted: null, updatedByUserId: ctx.workspace.user.id, updatedAt: deps.now() })
    .where(
      and(
        eq(schema.cloudAgentCredentials.organizationId, organizationId),
        eq(schema.cloudAgentCredentials.provider, E2B),
        ne(schema.cloudAgentCredentials.status, "revoked"),
      ),
    )
    .returning({ id: schema.cloudAgentCredentials.id, keyHint: schema.cloudAgentCredentials.keyHint });
  for (const row of revoked) {
    await recordCloudAudit({
      organizationId,
      projectId: null,
      actorType: ctx.surface === "cli" ? "cli" : "user",
      actorId: ctx.workspace.user.id,
      action: "cloud_agents.credential.removed",
      targetType: "cloud_agent_credential",
      targetId: row.id,
      requestId: ctx.requestId,
      before: { provider: E2B, keyHint: row.keyHint },
    });
  }
  return serializeE2b(null);
}

/** Every provider cloud agents know, with whether this organization can use it. */
export async function cloudProviderRegistry(organizationId: string, env: NodeJS.ProcessEnv): Promise<CloudProviderEntry[]> {
  const anthropic = await credentialRow(organizationId, "anthropic");
  const e2b = await credentialRow(organizationId, E2B);
  const anthropicReady = Boolean(anthropic?.secretEncrypted) && anthropic?.status === "active";
  const ravi = raviProviderEnabled(env);
  return [
    {
      name: "anthropic",
      title: "Claude Managed Agents",
      status: "available",
      configured: anthropicReady,
      capabilities: ANTHROPIC_CAPABILITIES,
      note: null,
    },
    {
      name: "ravi",
      title: "Ravi runtime on E2B",
      status: ravi ? "prototype" : "disabled",
      configured: ravi && anthropicReady && Boolean(e2b?.secretEncrypted) && e2b?.status === "active",
      capabilities: RAVI_CAPABILITIES,
      note: ravi
        ? "Prototype: the Ravi runtime in an E2B sandbox with the organization's model key and E2B key. No files, secrets, memory or outcomes yet."
        : `Prototype, off here (${RAVI_PROVIDER_FLAG}=1 turns it on).`,
    },
    {
      name: "openai",
      title: "OpenAI agents",
      status: "planned",
      configured: false,
      capabilities: null,
      note: "Planned: built once OpenAI's agents API leaves beta.",
    },
  ];
}

async function credentialRow(organizationId: string, provider: string) {
  const [row] = await db
    .select()
    .from(schema.cloudAgentCredentials)
    .where(
      and(
        eq(schema.cloudAgentCredentials.organizationId, organizationId),
        eq(schema.cloudAgentCredentials.provider, provider),
        ne(schema.cloudAgentCredentials.status, "revoked"),
      ),
    )
    .limit(1);
  return row ?? null;
}

function serializeE2b(row: typeof schema.cloudAgentCredentials.$inferSelect | null): CloudE2bCredential {
  const configured = Boolean(row?.secretEncrypted);
  return {
    provider: "e2b",
    configured,
    keyHint: configured ? (row?.keyHint ?? null) : null,
    status: !row || !configured ? "missing" : row.status === "invalid" ? "invalid" : "active",
    verifiedAt: configured ? (row?.verifiedAt?.toISOString() ?? null) : null,
  };
}
