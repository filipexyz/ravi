// Secrets outside the container (F1): values encrypted in the Console, added
// to a run's vault and substituted at egress for their hosts only. A project
// secret wins over the organization's secret of the same name. Values are
// never returned, logged or audited; only the last four characters show.
//
//   GET  secrets?project=       -> { secrets: CloudSecret[] }
//   POST secrets                { project?, name, value, allowedHosts } (admin) -> { secret }
//   POST secrets/<id>/remove    (admin) -> { secret }

import { randomUUID } from "node:crypto";

import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import { postgresErrorCode } from "@/server/console/bases/errors";
import { isUuidRef } from "@/server/console/ref";
import { db, schema } from "@/server/db";

import { assertAdminRole, assertCloudAgentsEnabled, type CloudContext, requireCloudProject } from "./access";
import { callProvider } from "./credential";
import { CLOUD_SECRET_NAME_PATTERN } from "@/server/console/library/definition";
import { personName } from "./deploy";
import { cloudError } from "./errors";
import type { CloudRoute, CloudRunLaunch, CloudRunStartCheck } from "./extensions";
import { recordCloudAudit } from "./records";
import { resolveSecrets, touchSecrets } from "./secret-values";
import type { CloudSecret } from "./types";
import { roleAllows } from "@/server/console/authorization";

export { orgSecretExists, readOrgSecretValue } from "./secret-values";

export const CLOUD_SECRET_MAX_HOSTS = 10;
const VALUE_MAX = 8192;
/** Values shorter than this show no hint: four characters of them would say too much. */
const HINT_MIN_LENGTH = 12;
const HOST_PATTERN = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const setSecretSchema = z
  .object({
    project: z.string().trim().min(1).max(200).nullable().optional(),
    name: z.string(),
    value: z.string(),
    allowedHosts: z.array(z.string()),
  })
  .strict();

export const secretRoutes: CloudRoute = async (ctx, method, segments, body, query) => {
  const [group, id, action, ...rest] = segments;
  if (group !== "secrets") return null;
  const json = (payload: unknown, status = 200) => ({ kind: "json" as const, status, payload });
  if (!id && method === "GET") return json(await listCloudSecrets(ctx, query.get("project")?.trim() || null));
  if (!id && method === "POST") {
    const result = await setCloudSecret(ctx, body);
    return json({ secret: result.secret }, result.created ? 201 : 200);
  }
  if (id && action === "remove" && rest.length === 0 && method === "POST") return json(await removeCloudSecret(ctx, id));
  return null;
};

/**
 * Names, hosts and hints, never values. With a project: its secrets and the
 * organization's. Without: the organization's, and every project's for owners
 * and admins.
 */
export async function listCloudSecrets(ctx: CloudContext, projectRef: string | null): Promise<{ secrets: CloudSecret[] }> {
  await assertCloudAgentsEnabled(ctx);
  const organizationId = ctx.workspace.organization.id;
  const table = schema.cloudAgentSecrets;
  let scope;
  if (projectRef) {
    const project = await requireCloudProject(ctx.workspace, projectRef, "read");
    scope = or(isNull(table.projectId), eq(table.projectId, project.id));
  } else if (!roleAllows(ctx.workspace.membership.role, "organization.cloud_agents.manage")) {
    scope = isNull(table.projectId);
  }
  const rows = await selectSecrets(and(eq(table.organizationId, organizationId), scope));
  return { secrets: rows.map(serializeSecret) };
}

export async function setCloudSecret(ctx: CloudContext, body: unknown): Promise<{ secret: CloudSecret; created: boolean }> {
  const deps = await assertCloudAgentsEnabled(ctx);
  assertAdminRole(ctx.workspace, "manage cloud agent secrets");
  const parsed = setSecretSchema.safeParse(body);
  if (!parsed.success) throw cloudError("validation_failed", "Send { project?, name, value, allowedHosts: [host] }.");
  const name = parsed.data.name.trim();
  if (!CLOUD_SECRET_NAME_PATTERN.test(name)) {
    throw cloudError("validation_failed", "name is an environment variable name: A-Z, 0-9 and _, starting with a letter (2-64 characters).");
  }
  // A value typed or piped in ends with a newline that is not part of it.
  const value = parsed.data.value.replace(/[\r\n]+$/, "");
  if (!value || value.length > VALUE_MAX) throw cloudError("validation_failed", `value is the secret itself (1 to ${VALUE_MAX} characters).`);
  const allowedHosts = parseAllowedHosts(parsed.data.allowedHosts);
  const project = parsed.data.project ? await requireCloudProject(ctx.workspace, parsed.data.project, "write") : null;
  const organizationId = ctx.workspace.organization.id;
  const valueHint = value.length >= HINT_MIN_LENGTH ? value.slice(-4) : null;

  // A concurrent first set of the same name loses the unique index once; the retry updates.
  for (let attempt = 0; ; attempt += 1) {
    try {
      const saved = await db.transaction(async (tx) => {
        const now = deps.now();
        const [existing] = await tx
          .select()
          .from(schema.cloudAgentSecrets)
          .where(secretScopeWhere(organizationId, project?.id ?? null, name))
          .for("update")
          .limit(1);
        const id = existing?.id ?? randomUUID();
        const valueEncrypted = deps.codec.encrypt(value, { organizationId, purpose: "secret", recordId: id });
        const [row] = existing
          ? await tx
              .update(schema.cloudAgentSecrets)
              .set({ valueEncrypted, valueHint, allowedHostsJson: allowedHosts, updatedByUserId: ctx.workspace.user.id, updatedAt: now })
              .where(eq(schema.cloudAgentSecrets.id, id))
              .returning()
          : await tx
              .insert(schema.cloudAgentSecrets)
              .values({
                id,
                organizationId,
                projectId: project?.id ?? null,
                name,
                valueEncrypted,
                valueHint,
                allowedHostsJson: allowedHosts,
                createdByUserId: ctx.workspace.user.id,
                updatedByUserId: ctx.workspace.user.id,
              })
              .returning();
        await recordCloudAudit(
          {
            organizationId,
            projectId: project?.id ?? null,
            actorType: ctx.surface === "cli" ? "cli" : "user",
            actorId: ctx.workspace.user.id,
            action: "cloud_agents.secret.set",
            targetType: "cloud_agent_secret",
            targetId: id,
            requestId: ctx.requestId,
            before: existing ? { name, allowedHosts: existing.allowedHostsJson, valueHint: existing.valueHint } : null,
            after: { name, projectId: project?.id ?? null, allowedHosts, valueHint },
          },
          tx,
        );
        return { id: row!.id, created: !existing };
      });
      const [row] = await selectSecrets(eq(schema.cloudAgentSecrets.id, saved.id));
      return { secret: serializeSecret(row!), created: saved.created };
    } catch (error) {
      if (attempt === 0 && postgresErrorCode(error) === "23505") continue;
      throw error;
    }
  }
}

export async function removeCloudSecret(ctx: CloudContext, secretId: string): Promise<{ secret: CloudSecret }> {
  await assertCloudAgentsEnabled(ctx);
  assertAdminRole(ctx.workspace, "manage cloud agent secrets");
  if (!isUuidRef(secretId)) throw cloudError("not_found", "Secret not found.");
  const organizationId = ctx.workspace.organization.id;
  const [row] = await selectSecrets(and(eq(schema.cloudAgentSecrets.id, secretId), eq(schema.cloudAgentSecrets.organizationId, organizationId)));
  if (!row) throw cloudError("not_found", "Secret not found.");
  await db.transaction(async (tx) => {
    await tx.delete(schema.cloudAgentSecrets).where(eq(schema.cloudAgentSecrets.id, row.secret.id));
    await recordCloudAudit(
      {
        organizationId,
        projectId: row.secret.projectId,
        actorType: ctx.surface === "cli" ? "cli" : "user",
        actorId: ctx.workspace.user.id,
        action: "cloud_agents.secret.removed",
        targetType: "cloud_agent_secret",
        targetId: row.secret.id,
        requestId: ctx.requestId,
        before: { name: row.secret.name, allowedHosts: row.secret.allowedHostsJson, valueHint: row.secret.valueHint },
      },
      tx,
    );
  });
  return { secret: serializeSecret(row) };
}

/**
 * Every secret the agent names exists for the run's project: `cloud_secret_missing`
 * before any provider call. With limited networking each secret's hosts must
 * also be reachable from the agent's environment, or the substituted request
 * could never leave the container.
 */
export async function assertRunSecrets(check: CloudRunStartCheck): Promise<void> {
  const names = check.config.secrets ?? [];
  if (names.length === 0) return;
  const resolved = await resolveSecrets(check.project.organizationId, check.project.id, names);
  const missing = names.filter((name) => !resolved.has(name));
  if (missing.length > 0) {
    throw cloudError(
      "cloud_secret_missing",
      `This agent uses ${missing.join(", ")}, which ${missing.length === 1 ? "is" : "are"} not set for this project or organization. An owner or admin sets ${missing.length === 1 ? "it" : "them"} with \`ravi cloud secrets set\` or in the Console.`,
      { missing },
    );
  }
  if ((check.config.networking ?? "limited") !== "limited") return;
  const environmentHosts = check.config.allowedHosts ?? [];
  for (const name of names) {
    const unreachable = resolved.get(name)!.allowedHostsJson.filter((host) => !environmentHosts.some((allowed) => hostsOverlap(allowed, host)));
    if (unreachable.length > 0) {
      throw cloudError(
        "validation_failed",
        `Secret ${name} is used for ${unreachable.join(", ")}, which this agent's environment cannot reach. Add ${unreachable.length === 1 ? "it" : "them"} to cloud.environment.allowedHosts.`,
        { secret: name, hosts: unreachable },
      );
    }
  }
}

/** Adds the agent's secrets to the run's vault, each substituted for its own hosts only. */
export async function addRunSecrets(launch: CloudRunLaunch, vaultId: string): Promise<void> {
  const names = launch.config.secrets ?? [];
  if (names.length === 0) return;
  if (!launch.provider.capabilities.egressSecrets) {
    throw cloudError("cloud_agent_provider_unsupported", "This agent's provider cannot substitute secrets at egress.", { reason: "secrets" });
  }
  const organizationId = launch.run.organizationId;
  const resolved = await resolveSecrets(organizationId, launch.run.projectId, names);
  const missing = names.filter((name) => !resolved.has(name));
  if (missing.length > 0) {
    // Removed between the start check and the launch.
    throw cloudError("cloud_secret_missing", `${missing.join(", ")} ${missing.length === 1 ? "was" : "were"} removed while the run started.`, { missing });
  }
  for (const name of names) {
    const row = resolved.get(name)!;
    const value = launch.deps.codec.decrypt(row.valueEncrypted, { organizationId, purpose: "secret", recordId: row.id });
    await callProvider(organizationId, launch.deps, () => launch.provider.addEgressSecret(vaultId, { name, value, hosts: row.allowedHostsJson }));
  }
  await touchSecrets([...resolved.values()].map((row) => row.id), launch.deps.now());
}

/** Hosts are lowercase hostnames or `*.` wildcards, 1 to 10, without repeats. */
export function parseAllowedHosts(raw: readonly string[]): string[] {
  const hosts: string[] = [];
  for (const entry of raw) {
    const host = entry.trim().toLowerCase();
    if (!HOST_PATTERN.test(host)) {
      throw cloudError("validation_failed", `allowedHosts: ${JSON.stringify(entry.slice(0, 80))} is not a hostname such as api.example.com or *.example.com.`);
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  if (hosts.length === 0 || hosts.length > CLOUD_SECRET_MAX_HOSTS) {
    throw cloudError("validation_failed", `allowedHosts lists the 1 to ${CLOUD_SECRET_MAX_HOSTS} hosts the secret is sent to.`);
  }
  return hosts;
}

/** Whether two host patterns (hostnames or `*.` wildcards) can name the same host. */
export function hostsOverlap(a: string, b: string) {
  const base = (host: string) => host.replace(/^\*\./, "");
  const covers = (pattern: string, host: string) =>
    pattern.startsWith("*.") ? base(host) === base(pattern) || base(host).endsWith(`.${base(pattern)}`) : pattern === host;
  return covers(a, b) || covers(b, a);
}

function secretScopeWhere(organizationId: string, projectId: string | null, name: string) {
  const table = schema.cloudAgentSecrets;
  return and(eq(table.organizationId, organizationId), projectId ? eq(table.projectId, projectId) : isNull(table.projectId), eq(table.name, name));
}

async function selectSecrets(where: ReturnType<typeof and>) {
  return db
    .select({ secret: schema.cloudAgentSecrets, updaterName: schema.users.displayName, updaterEmail: schema.users.primaryEmail })
    .from(schema.cloudAgentSecrets)
    .leftJoin(schema.users, eq(schema.users.id, schema.cloudAgentSecrets.updatedByUserId))
    .where(where)
    .orderBy(asc(schema.cloudAgentSecrets.name), sql`${schema.cloudAgentSecrets.projectId} is not null`, asc(schema.cloudAgentSecrets.projectId));
}

function serializeSecret(row: Awaited<ReturnType<typeof selectSecrets>>[number]): CloudSecret {
  const secret = row.secret;
  return {
    id: secret.id,
    projectId: secret.projectId,
    name: secret.name,
    valueHint: secret.valueHint,
    allowedHosts: secret.allowedHostsJson,
    updatedAt: secret.updatedAt.toISOString(),
    updatedBy: secret.updatedByUserId ? { id: secret.updatedByUserId, name: personName(row.updaterName, row.updaterEmail) } : null,
    lastUsedAt: secret.lastUsedAt?.toISOString() ?? null,
  };
}
