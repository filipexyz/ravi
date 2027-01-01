// The cloud agents routes under `/api/cli/cloud-agents/...` (CLI bearer auth,
// the Library route's scopes: no new scope, no new `ravi login`):
//
//   GET  credential                       POST credential            POST credential/remove
//   GET  agents?project=                  POST agents/deploy
//   GET  agents/<id>                      POST agents/<id>/archive
//   POST runs                             GET  runs?project=&agent=&status=&cursor=&origin=installation
//   GET  runs/<id>                        GET  runs/<id>/events?after=
//   POST runs/<id>/messages               POST runs/<id>/stop
//   POST runs/<id>/approvals/<approvalId> GET  runs/<id>/outputs/<outputId>   (bytes)
//   POST runs/<id>/delivered
//   GET  schedules?project=               POST schedules
//   POST schedules/<id>                   POST schedules/<id>/delete
//
// The product routes (webhook secret, questions, threads, secrets, memory,
// triggers, credits, caps, settings, catalog, workers) are listed in
// `product-hooks.ts` and matched first.

import type { CliActorOptions } from "@/server/cli/actor";
import type { CliAuthContext } from "@/server/cli/auth";
import { cliApiError } from "@/server/cli/errors";

import type { CloudContext, CloudDeps } from "./access";
import { decideCloudApproval } from "./approvals";
import { getCloudCredential, removeCloudCredential, setCloudCredential } from "./credential";
import { archiveCloudAgent, deployCloudAgent, getCloudAgent, listCloudAgents } from "./deploy";
import { cloudError } from "./errors";
import {
  downloadCloudRunOutput,
  getCloudRun,
  listCloudRunEvents,
  listCloudRuns,
  markCloudRunDelivered,
  sendCloudRunMessage,
  serializeRunById,
  startCloudRun,
  stopCloudRun,
} from "./runs";
import { CLOUD_PRODUCT_ROUTES } from "./product-hooks";
import { createCloudSchedule, deleteCloudSchedule, listCloudSchedules, updateCloudSchedule } from "./schedules";
import { resolveCloudDeps } from "./access";

export const CLOUD_AGENTS_CLI_READ_SCOPES = ["console.projects.read"] as const;
export const CLOUD_AGENTS_CLI_WRITE_SCOPES = ["console.projects.link"] as const;
/** Room for 3 MB of run input files as base64 (about 4.2 MB); Vercel refuses bodies over 4.5 MB anyway. */
export const CLOUD_AGENTS_MAX_BODY_BYTES = 4.5 * 1024 * 1024;
/**
 * How the CLI route resolves the person of the turn: the method decides read
 * or write, and a named person who cannot be resolved (not linked, binding not
 * approved by them, not a member) is refused with `ACTOR_NOT_LINKED` on reads
 * too, as on every CLI route, so an unlinked contact's turn never reads the
 * operator's runs.
 */
export const CLOUD_AGENTS_CLI_ACTOR_OPTIONS = {} as const satisfies CliActorOptions;

export type CloudAgentsCliRequest = {
  auth: Pick<CliAuthContext, "membership" | "organization" | "scopes" | "user" | "delegation"> & { localInstallation: { id: string } | null };
  requestId: string;
  method: string;
  segments: readonly string[];
  body: unknown;
  searchParams: URLSearchParams;
  deps?: CloudDeps;
};

export type CloudAgentsCliResult =
  | { kind: "json"; status: number; payload: unknown }
  | { kind: "bytes"; status: number; body: ReadableStream<Uint8Array> | null; contentType: string; name: string; size: number | null };

export async function handleCloudAgentsCliRequest(request: CloudAgentsCliRequest): Promise<CloudAgentsCliResult> {
  const method = request.method.toUpperCase();
  const scopes = method === "GET" ? CLOUD_AGENTS_CLI_READ_SCOPES : CLOUD_AGENTS_CLI_WRITE_SCOPES;
  for (const scope of scopes) {
    if (!request.auth.scopes.includes(scope)) {
      throw cliApiError(403, "PROJECT_ACCESS_DENIED", `This CLI session lacks the ${scope} scope. Log in again to grant it.`);
    }
  }
  const role = request.auth.membership.role;
  if (!role) throw cliApiError(403, "ORG_ACCESS_DENIED");
  const ctx: CloudContext = {
    workspace: {
      user: { id: request.auth.user.id },
      organization: { id: request.auth.organization.id, slug: request.auth.organization.slug },
      membership: { role },
    },
    requestId: request.requestId,
    surface: "cli",
    localInstallationId: request.auth.localInstallation?.id ?? null,
    actingForContact: Boolean(request.auth.delegation),
    deps: request.deps,
  };
  return routeCloudAgentsRequest(ctx, method, request.segments, request.body, request.searchParams);
}

export async function routeCloudAgentsRequest(
  ctx: CloudContext,
  method: string,
  segments: readonly string[],
  body: unknown,
  query: URLSearchParams,
): Promise<CloudAgentsCliResult> {
  const json = (payload: unknown, status = 200): CloudAgentsCliResult => ({ kind: "json", status, payload });
  const [group, id, action, subId, ...rest] = segments;
  const param = (name: string) => query.get(name)?.trim() || null;

  for (const route of CLOUD_PRODUCT_ROUTES) {
    const result = await route(ctx, method, segments, body, query);
    if (result) return result;
  }

  if (group === "credential") {
    if (!id && method === "GET") return json({ credential: await getCloudCredential(ctx) });
    if (!id && method === "POST") return json({ credential: await setCloudCredential(ctx, body) });
    if (id === "remove" && !action && method === "POST") return json({ credential: await removeCloudCredential(ctx) });
  }

  if (group === "agents") {
    if (!id && method === "GET") return json(await listCloudAgents(ctx, param("project")));
    if (id === "deploy" && !action && method === "POST") {
      const result = await deployCloudAgent(ctx, body);
      return json(result, result.changed ? 201 : 200);
    }
    if (id && !action && method === "GET") return json(await getCloudAgent(ctx, id));
    if (id && action === "archive" && !subId && method === "POST") return json(await archiveCloudAgent(ctx, id));
  }

  if (group === "runs") {
    if (!id && method === "POST") return json(await startCloudRun(ctx, withTrigger(body)), 201);
    if (!id && method === "GET") {
      return json(
        await listCloudRuns(ctx, {
          project: param("project"),
          agent: param("agent"),
          status: param("status"),
          cursor: param("cursor"),
          origin: param("origin"),
          limit: param("limit") ? Number(param("limit")) : null,
        }),
      );
    }
    if (id && !action && method === "GET") return json(await getCloudRun(ctx, id));
    if (id && action === "events" && !subId && method === "GET") return json(await listCloudRunEvents(ctx, id, param("after")));
    if (id && action === "messages" && !subId && method === "POST") return json(await sendCloudRunMessage(ctx, id, body));
    if (id && action === "stop" && !subId && method === "POST") return json(await stopCloudRun(ctx, id));
    if (id && action === "delivered" && !subId && method === "POST") return json(await markCloudRunDelivered(ctx, id, body));
    if (id && action === "approvals" && subId && rest.length === 0 && method === "POST") {
      await decideCloudApproval(ctx, id, subId, body);
      return json({ run: await serializeRunById(resolveCloudDeps(ctx.deps), id, { outputs: false }) });
    }
    if (id && action === "outputs" && subId && rest.length === 0 && method === "GET") {
      const file = await downloadCloudRunOutput(ctx, id, subId);
      return { kind: "bytes", status: 200, body: file.body, contentType: file.contentType, name: file.name, size: file.size };
    }
  }

  if (group === "schedules") {
    if (!id && method === "GET") return json(await listCloudSchedules(ctx, param("project")));
    if (!id && method === "POST") return json(await createCloudSchedule(ctx, body), 201);
    if (id && !action && method === "POST") return json(await updateCloudSchedule(ctx, id, body));
    if (id && action === "delete" && !subId && method === "POST") return json(await deleteCloudSchedule(ctx, id));
  }

  throw cloudError("not_found", "Unknown cloud agents route.");
}

/** A CLI run with a task origin is a task run unless the body says otherwise. */
function withTrigger(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  const origin = record.origin as { kind?: unknown } | undefined;
  if (record.trigger === undefined && origin?.kind === "task") return { ...record, trigger: "task" };
  return body;
}
