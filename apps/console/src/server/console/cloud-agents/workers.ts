// The Ravi daemon as executor (F4): self-hosted environments served by a local
// installation's worker. The Console only assigns an agent's environment to an
// installation and tracks the worker's heartbeat; the environment key is typed
// into the daemon (`ravi cloud worker key set`) and never reaches the Console.
//
//   GET  workers                     -> { workers: CloudWorker[] } (the caller installation's)
//   GET  workers?project=<id|slug>   -> { workers: CloudWorker[] } (that project's agents', for the Console UI)
//   GET  workers?agent=<id>          -> { workers: CloudWorker[] } (one agent's)
//   POST workers/<id>/heartbeat      { status?: "online" | "offline" | "disabled", error?: string | null } -> { worker }
//   GET  providers                   -> { providers: CloudProviderEntry[] } (`ravi-provider.ts`; OpenAI is planned)
//   GET  providers/e2b               -> { provider }  (the organization's E2B key, never echoed)
//   POST providers/e2b               { apiKey } (admin)        POST providers/e2b/remove (admin)

import { and, eq, isNull, lt, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { isUuidRef } from "@/server/console/ref";
import { db, schema } from "@/server/db";

import { assertAdminRole, assertCloudAgentsEnabled, assertCloudProjectAccess, type CloudContext, requireCloudProject } from "./access";
import type { CloudAgentConfig, CloudAgentRow } from "./deploy";
import type { CloudPlacement } from "@/server/console/library/definition";
import { cloudError } from "./errors";
import type { CloudRoute, CloudRunStartCheck, CloudTickInput } from "./extensions";
import { assertRaviProviderAvailable, cloudProviderRegistry, getE2bCredential, removeE2bCredential, setE2bCredential } from "./ravi-provider";
import type { CloudWorker } from "./types";

/** A worker not seen for this long is offline: run starts are refused and the tick marks it. */
export const CLOUD_WORKER_ONLINE_MS = 120_000;

type WorkerRow = typeof schema.cloudAgentWorkers.$inferSelect;

const heartbeatSchema = z
  .object({
    /** `offline` with an error: the worker is configured but failing on the installation. */
    status: z.enum(["online", "offline", "disabled"]).optional(),
    error: z.string().max(2000).nullable().optional(),
  })
  .strict();

export const workerRoutes: CloudRoute = async (ctx, method, segments, body, query) => {
  const json = (payload: unknown, status = 200) => ({ kind: "json" as const, status, payload });
  const [group, id, action, ...rest] = segments;
  if (group === "workers") {
    if (!id && method === "GET") {
      return json(await listCloudWorkers(ctx, { project: query.get("project")?.trim() || null, agent: query.get("agent")?.trim() || null }));
    }
    if (id && action === "heartbeat" && rest.length === 0 && method === "POST") return json(await recordWorkerHeartbeat(ctx, id, body));
    return null;
  }
  if (group === "providers") {
    if (!id && method === "GET") {
      const deps = await assertCloudAgentsEnabled(ctx);
      return json({ providers: await cloudProviderRegistry(ctx.workspace.organization.id, deps.env) });
    }
    if (id === "e2b" && !action && method === "GET") return json({ provider: await getE2bCredential(ctx) });
    if (id === "e2b" && !action && method === "POST") return json({ provider: await setE2bCredential(ctx, body) });
    if (id === "e2b" && action === "remove" && rest.length === 0 && method === "POST") return json({ provider: await removeE2bCredential(ctx) });
  }
  return null;
};

/**
 * The installation that serves an `installation` placement, or null for the
 * cloud. Only owners and admins place an agent on a machine; the default is
 * the deployer's own installation, which must belong to the organization and
 * be active.
 */
export async function placementInstallation(ctx: CloudContext, placement: CloudPlacement, requested: string | null): Promise<string | null> {
  if (placement !== "installation") {
    if (requested) throw cloudError("validation_failed", "installation is only for agents with cloud.environment.placement \"installation\".");
    return null;
  }
  assertAdminRole(ctx.workspace, "deploy agents that run their tools on a Ravi installation");
  const installationId = requested ?? ctx.localInstallationId ?? null;
  if (!installationId) {
    throw cloudError(
      "validation_failed",
      "Name the installation that runs this agent (deploy { installation }), or deploy from the CLI of that installation.",
    );
  }
  if (!isUuidRef(installationId)) throw cloudError("not_found", "Installation not found in this organization, or it is not active.");
  const [installation] = await db
    .select({ id: schema.localInstallations.id })
    .from(schema.localInstallations)
    .where(
      and(
        eq(schema.localInstallations.id, installationId),
        eq(schema.localInstallations.organizationId, ctx.workspace.organization.id),
        eq(schema.localInstallations.status, "active"),
        isNull(schema.localInstallations.revokedAt),
      ),
    )
    .limit(1);
  if (!installation) throw cloudError("not_found", "Installation not found in this organization, or it is not active.");
  return installation.id;
}

/**
 * After a deploy saved the agent row: one worker assignment per agent
 * placement. A new environment (or a new installation) waits for its key
 * again; assignments the placement no longer names are removed.
 */
export async function syncCloudAgentWorker(agent: CloudAgentRow, now: Date): Promise<void> {
  const installationId = agent.placement === "installation" ? agent.placementInstallationId : null;
  const environmentId = installationId ? agent.providerEnvironmentId : null;
  await db.transaction(async (tx) => {
    await tx
      .delete(schema.cloudAgentWorkers)
      .where(
        and(
          eq(schema.cloudAgentWorkers.agentId, agent.id),
          installationId ? ne(schema.cloudAgentWorkers.installationId, installationId) : undefined,
        ),
      );
    if (!installationId || !environmentId) return;
    await tx
      .insert(schema.cloudAgentWorkers)
      .values({
        organizationId: agent.organizationId,
        agentId: agent.id,
        installationId,
        providerEnvironmentId: environmentId,
        status: "waiting_key",
      })
      .onConflictDoUpdate({
        target: [schema.cloudAgentWorkers.agentId, schema.cloudAgentWorkers.installationId],
        set: {
          providerEnvironmentId: environmentId,
          // Another environment takes another key: back to waiting for the first heartbeat.
          status: sql`case when ${schema.cloudAgentWorkers.providerEnvironmentId} = ${environmentId} then ${schema.cloudAgentWorkers.status} else 'waiting_key' end`,
          lastSeenAt: sql`case when ${schema.cloudAgentWorkers.providerEnvironmentId} = ${environmentId} then ${schema.cloudAgentWorkers.lastSeenAt} else null end`,
          lastError: sql`case when ${schema.cloudAgentWorkers.providerEnvironmentId} = ${environmentId} then ${schema.cloudAgentWorkers.lastError} else null end`,
          updatedAt: now,
        },
      });
  });
}

/**
 * The assignments of a project's agents or of one agent (Console UI; any member
 * who can read the project), else the caller installation's (CLI).
 */
export async function listCloudWorkers(
  ctx: CloudContext,
  filter: { project?: string | null; agent?: string | null } = {},
): Promise<{ workers: CloudWorker[] }> {
  await assertCloudAgentsEnabled(ctx);
  const organizationId = ctx.workspace.organization.id;
  const agentId = filter.agent ?? null;
  if (filter.project) {
    const project = await requireCloudProject(ctx.workspace, filter.project, "read");
    return {
      workers: await selectWorkers(
        and(
          eq(schema.cloudAgentWorkers.organizationId, organizationId),
          eq(schema.cloudAgents.projectId, project.id),
          agentId && isUuidRef(agentId) ? eq(schema.cloudAgentWorkers.agentId, agentId) : undefined,
        ),
      ),
    };
  }
  if (agentId) {
    if (!isUuidRef(agentId)) throw cloudError("not_found", "Cloud agent not found.");
    const [agent] = await db
      .select({ id: schema.cloudAgents.id, projectId: schema.cloudAgents.projectId })
      .from(schema.cloudAgents)
      .where(and(eq(schema.cloudAgents.id, agentId), eq(schema.cloudAgents.organizationId, organizationId)))
      .limit(1);
    if (!agent) throw cloudError("not_found", "Cloud agent not found.");
    await assertCloudProjectAccess(ctx.workspace, agent.projectId, "read");
    return { workers: await selectWorkers(and(eq(schema.cloudAgentWorkers.agentId, agent.id))) };
  }
  if (!ctx.localInstallationId) {
    throw cloudError(
      "validation_failed",
      "Workers are listed by a logged-in local installation (ravi cloud worker list), per project (?project=<id>) or per agent (?agent=<id>).",
    );
  }
  return {
    workers: await selectWorkers(
      and(eq(schema.cloudAgentWorkers.organizationId, organizationId), eq(schema.cloudAgentWorkers.installationId, ctx.localInstallationId)),
    ),
  };
}

/** A worker's heartbeat; only the installation the worker belongs to sends it. */
export async function recordWorkerHeartbeat(ctx: CloudContext, workerId: string, body: unknown): Promise<{ worker: CloudWorker }> {
  const deps = await assertCloudAgentsEnabled(ctx);
  const parsed = heartbeatSchema.safeParse(body ?? {});
  if (!parsed.success) throw cloudError("validation_failed", "Send { status?: \"online\" | \"offline\" | \"disabled\", error?: string | null }.");
  if (!ctx.localInstallationId || !isUuidRef(workerId)) throw cloudError("not_found", "Worker not found on this installation.");
  const now = deps.now();
  const error = parsed.data.error?.trim() ? parsed.data.error.trim().slice(0, 500) : null;
  const [row] = await db
    .update(schema.cloudAgentWorkers)
    .set({ status: parsed.data.status ?? "online", lastSeenAt: now, lastError: error, updatedAt: now })
    .where(
      and(
        eq(schema.cloudAgentWorkers.id, workerId),
        eq(schema.cloudAgentWorkers.organizationId, ctx.workspace.organization.id),
        eq(schema.cloudAgentWorkers.installationId, ctx.localInstallationId),
      ),
    )
    .returning({ id: schema.cloudAgentWorkers.id });
  if (!row) throw cloudError("not_found", "Worker not found on this installation.");
  const [worker] = await selectWorkers(eq(schema.cloudAgentWorkers.id, row.id));
  return { worker: worker! };
}

/**
 * Run start: an agent placed on an installation needs its worker seen in the
 * last 120 s (`cloud_worker_offline`). An agent on the Ravi provider needs the
 * provider enabled (`cloud_agent_provider_unsupported`) and its keys.
 */
export async function assertWorkerOnline(check: CloudRunStartCheck): Promise<void> {
  if (check.config.provider === "ravi") await assertRaviProviderAvailable(check.agent.organizationId, check.deps);
  if (check.agent.placement !== "installation" && check.config.placement !== "installation") return;
  const installationId = check.agent.placementInstallationId;
  const [worker] = installationId
    ? await db
        .select()
        .from(schema.cloudAgentWorkers)
        .where(and(eq(schema.cloudAgentWorkers.agentId, check.agent.id), eq(schema.cloudAgentWorkers.installationId, installationId)))
        .limit(1)
    : [];
  const now = check.deps.now().getTime();
  if (worker && worker.status === "online" && worker.lastSeenAt && now - worker.lastSeenAt.getTime() <= CLOUD_WORKER_ONLINE_MS) return;
  throw cloudError("cloud_worker_offline", offlineMessage(worker ?? null), {
    workerId: worker?.id ?? null,
    installationId: installationId ?? null,
    status: worker?.status ?? null,
    lastSeenAt: worker?.lastSeenAt?.toISOString() ?? null,
  });
}

/**
 * Run start: repositories of the start body are mounted only in the provider's
 * containers, so an agent placed on an installation takes none (its definition
 * cannot name any either: `definition.ts`).
 */
export function assertPlacementRepositories(config: Pick<CloudAgentConfig, "placement">, repositories: readonly unknown[]) {
  if (config.placement !== "installation" || repositories.length === 0) return;
  throw cloudError(
    "validation_failed",
    "This agent runs its tools on a Ravi installation, where repositories are not mounted: clone the repository on the installation instead.",
  );
}

/** Tick: marks workers without a heartbeat in the last 120 s offline. */
export async function runWorkersTick(input: CloudTickInput): Promise<number> {
  const now = input.deps.now();
  const rows = await db
    .update(schema.cloudAgentWorkers)
    .set({ status: "offline", updatedAt: now })
    .where(
      and(
        eq(schema.cloudAgentWorkers.status, "online"),
        lt(schema.cloudAgentWorkers.lastSeenAt, new Date(now.getTime() - CLOUD_WORKER_ONLINE_MS)),
      ),
    )
    .returning({ id: schema.cloudAgentWorkers.id });
  return rows.length;
}

function offlineMessage(worker: WorkerRow | null) {
  if (!worker) return "This agent runs on a Ravi installation that has no worker for it: deploy it again from that installation.";
  switch (worker.status) {
    case "waiting_key":
      return `The installation's worker has no environment key yet: generate one for environment ${worker.providerEnvironmentId} in the provider console and type it with \`ravi cloud worker key set ${worker.id}\`.`;
    case "disabled":
      return "The cloud worker is turned off on its installation: `ravi cloud worker enable --execute` there.";
    default:
      return "The installation that runs this agent's tools was not seen in the last 120 seconds: start its Ravi daemon.";
  }
}

async function selectWorkers(where: ReturnType<typeof and>): Promise<CloudWorker[]> {
  const rows = await db
    .select({ worker: schema.cloudAgentWorkers, agentName: schema.cloudAgents.name, projectId: schema.cloudAgents.projectId })
    .from(schema.cloudAgentWorkers)
    .innerJoin(schema.cloudAgents, eq(schema.cloudAgents.id, schema.cloudAgentWorkers.agentId))
    .where(and(where, ne(schema.cloudAgents.status, "archived")))
    .orderBy(schema.cloudAgents.name);
  return rows.map(({ worker, agentName, projectId }) => ({
    id: worker.id,
    agentId: worker.agentId,
    agentName,
    projectId,
    installationId: worker.installationId,
    providerEnvironmentId: worker.providerEnvironmentId,
    status: (["waiting_key", "online", "offline", "disabled"].includes(worker.status) ? worker.status : "offline") as CloudWorker["status"],
    lastSeenAt: worker.lastSeenAt?.toISOString() ?? null,
    lastError: worker.lastError,
  }));
}
