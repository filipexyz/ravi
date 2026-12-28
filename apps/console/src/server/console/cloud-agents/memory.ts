// Memory (F2): one memory store per agent, or per agent and person, mounted
// read-write under `/mnt/memory/<name>`. Stores are created lazily by the
// first run that needs one and kept per credential: a new organization key
// starts new stores, since the old ones live in another provider account.
//
//   POST agents/<id>/memory/reset   (admin) -> { agent, memory }

import { and, eq, isNull, sql } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { assertAdminRole, assertCloudAgentsEnabled } from "./access";
import { callProvider, organizationProvider } from "./credential";
import type { CloudMemoryScope } from "@/server/console/library/definition";
import { type CloudAgentConfig, type CloudAgentRow, loadAgentForCaller, serializeCloudAgentById } from "./deploy";
import { cloudError } from "./errors";
import type { CloudRoute, CloudRunLaunch } from "./extensions";
import type { ProviderMemoryResource } from "./providers/types";
import { recordCloudAudit } from "./records";

export type CloudAgentMemory = { scope: CloudMemoryScope | null; storeCount: number };

type MemoryStoreRow = typeof schema.cloudAgentMemoryStores.$inferSelect;

const AGENT_INSTRUCTIONS =
  "This is your memory across runs of this agent, shared by every person who runs it. Read it before you start; " +
  "keep durable facts, decisions, preferences and lessons there, short and organized by topic. " +
  "Never write credentials, tokens, passwords or other secrets to it.";

const PERSON_INSTRUCTIONS =
  "This is your memory across runs of this agent for the person who started this run; other people's runs do not see it. " +
  "Read it before you start; keep durable facts, preferences and lessons about this person's work there, short and organized by topic. " +
  "Never write credentials, tokens, passwords or other secrets to it.";

export const memoryRoutes: CloudRoute = async (ctx, method, segments) => {
  const [group, id, area, action, ...rest] = segments;
  if (group !== "agents" || !id || area !== "memory" || action !== "reset" || rest.length > 0 || method !== "POST") return null;
  return { kind: "json", status: 200, payload: await resetAgentMemory(ctx, id) };
};

/**
 * The memory stores of a run, created lazily: the agent's store, or the one
 * of the agent and the run's person. Empty when the agent has no memory.
 */
export async function runMemoryResources(launch: CloudRunLaunch): Promise<ProviderMemoryResource[]> {
  const scope = launch.config.memory ?? null;
  if (!scope) return [];
  if (!launch.provider.capabilities.memory) {
    throw cloudError("cloud_agent_provider_unsupported", "This agent's provider has no memory stores.", { reason: "memory" });
  }
  const { agent, run } = launch;
  const userId = scope === "person" ? run.actorUserId : null;
  if (scope === "person" && !userId) {
    throw cloudError("validation_failed", "This agent keeps memory per person, and this run has no person.");
  }
  const credentialId = agentCredentialId(launch.config);
  const existing = await activeStore(agent.id, scope, userId, credentialId);
  if (existing) return [resource(existing.providerMemoryStoreId, scope)];

  const { storeId } = await callProvider(run.organizationId, launch.deps, () =>
    launch.provider.createMemoryStore({
      name: scope === "person" ? `${agent.name} personal memory` : `${agent.name} memory`,
      description:
        scope === "person"
          ? `Ravi cloud agent ${agent.name}: memory for one person's runs.`
          : `Ravi cloud agent ${agent.name}: memory shared by every run.`,
      metadata: {
        ravi_organization: run.organizationId,
        ravi_project: agent.projectId,
        ravi_agent: agent.id,
        ravi_scope: scope,
        ...(userId ? { ravi_user: userId } : {}),
      },
    }),
  );
  const now = launch.deps.now();
  const [inserted] = await db
    .insert(schema.cloudAgentMemoryStores)
    .values({
      organizationId: run.organizationId,
      agentId: agent.id,
      scope,
      userId,
      provider: launch.provider.name,
      providerMemoryStoreId: storeId,
      credentialId,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();
  if (inserted) return [resource(inserted.providerMemoryStoreId, scope)];

  // Another run created the store first: use it, and drop the one made here.
  const winner = await activeStore(agent.id, scope, userId, credentialId);
  await callProvider(run.organizationId, launch.deps, () => launch.provider.archiveMemoryStore(storeId)).catch(() => undefined);
  if (!winner) throw cloudError("provider_error", "The agent's memory store could not be saved; try again.");
  return [resource(winner.providerMemoryStoreId, scope)];
}

/** The scope and active store count of `GET agents/<id>`. */
export async function agentMemorySummary(agent: Pick<CloudAgentRow, "id" | "configJson">): Promise<CloudAgentMemory> {
  const config = (agent.configJson ?? {}) as Partial<CloudAgentConfig>;
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.cloudAgentMemoryStores)
    .where(and(eq(schema.cloudAgentMemoryStores.agentId, agent.id), isNull(schema.cloudAgentMemoryStores.archivedAt)));
  return { scope: config.memory ?? null, storeCount: row?.count ?? 0 };
}

/**
 * Archives every active store of the agent: the next run starts with an empty
 * memory. Stores of the current key are archived at the provider too; those of
 * an older key live in another account and are only marked here.
 */
export async function resetAgentMemory(ctx: Parameters<CloudRoute>[0], agentId: string) {
  const deps = await assertCloudAgentsEnabled(ctx);
  const agent = await loadAgentForCaller(ctx, agentId, "write");
  assertAdminRole(ctx.workspace, "reset an agent's memory");
  const stores = await db
    .select()
    .from(schema.cloudAgentMemoryStores)
    .where(and(eq(schema.cloudAgentMemoryStores.agentId, agent.id), isNull(schema.cloudAgentMemoryStores.archivedAt)));

  if (stores.length > 0) {
    const credentialId = agentCredentialId((agent.configJson ?? {}) as Partial<CloudAgentConfig>);
    const atProvider = stores.filter((store) => store.credentialId === credentialId);
    if (atProvider.length > 0) {
      const { provider } = await organizationProvider(agent.organizationId, deps);
      for (const store of atProvider) {
        await callProvider(agent.organizationId, deps, () => provider.archiveMemoryStore(store.providerMemoryStoreId));
      }
    }
    const now = deps.now();
    await db.transaction(async (tx) => {
      for (const store of stores) {
        await tx
          .update(schema.cloudAgentMemoryStores)
          .set({ archivedAt: now, updatedAt: now })
          .where(and(eq(schema.cloudAgentMemoryStores.id, store.id), isNull(schema.cloudAgentMemoryStores.archivedAt)));
      }
      await recordCloudAudit(
        {
          organizationId: agent.organizationId,
          projectId: agent.projectId,
          actorType: ctx.surface === "cli" ? "cli" : "user",
          actorId: ctx.workspace.user.id,
          action: "cloud_agents.memory.reset",
          targetType: "cloud_agent",
          targetId: agent.id,
          requestId: ctx.requestId,
          after: { archivedStores: stores.length, scopes: [...new Set(stores.map((store) => store.scope))] },
        },
        tx,
      );
    });
  }
  return { agent: await serializeCloudAgentById(agent.id), memory: await agentMemorySummary(agent) };
}

function agentCredentialId(config: Partial<CloudAgentConfig>) {
  // The key the agent's provider objects were made with: its sessions, and so its stores, live in that account.
  return config.credentialId ?? null;
}

async function activeStore(agentId: string, scope: CloudMemoryScope, userId: string | null, credentialId: string | null): Promise<MemoryStoreRow | null> {
  const table = schema.cloudAgentMemoryStores;
  const [row] = await db
    .select()
    .from(table)
    .where(
      and(
        eq(table.agentId, agentId),
        eq(table.scope, scope),
        userId ? eq(table.userId, userId) : isNull(table.userId),
        credentialId ? eq(table.credentialId, credentialId) : isNull(table.credentialId),
        isNull(table.archivedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

function resource(storeId: string, scope: CloudMemoryScope): ProviderMemoryResource {
  return { storeId, access: "read_write", instructions: scope === "person" ? PERSON_INSTRUCTIONS : AGENT_INSTRUCTIONS };
}
