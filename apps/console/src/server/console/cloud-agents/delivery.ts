// Where a run's result, approvals and questions go (F1): the delivery target
// of a run, and the inbox events and page-room message that carry them.
//
// A `session` delivery goes to one local installation (the daemon that
// started the run) as `local_installation` inbox items; the OSS relays them
// into the session's chat. A `page_room` delivery is Console-side: the result
// is posted into the Pages chat room, never through the OSS. The Console
// decides what each target may see; the OSS only transports and renders.

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { AGENT_INBOX_TARGET_LOCAL_INSTALLATION, recordAgentInboxItem } from "@/server/console/agent-inbox";
import { db, schema } from "@/server/db";
import type { JsonRecord } from "@/server/db/schema";

import { activeMemberRole, canSeeCloudRun, type CloudContext, type ResolvedCloudDeps } from "./access";
import { billingModeOf, callProvider, organizationProvider } from "./credential";
import { personName } from "./deploy";
import { cloudError } from "./errors";
import { type CloudRunRow, runUrl } from "./lifecycle";
import { cloudFx, usdToBrl } from "./money";
import type { CloudDelivery, CloudRunOutput, CloudRunStatus, CloudRunTrigger } from "./types";

/** Most result text a `run.result` event carries. */
export const CLOUD_RESULT_MAX_CHARS = 12_000;
/** Most tool input an `approval.requested` event previews. */
export const CLOUD_DELIVERY_PREVIEW_MAX = 2_000;
/** Most result text quoted in a page room. */
const ROOM_RESULT_MAX_CHARS = 4_000;

const NONE: CloudDelivery = { kind: "none" };

const chatSchema = z
  .object({
    channel: z.string().trim().min(1).max(40),
    chatId: z.string().trim().min(1).max(300),
    threadId: z.string().trim().min(1).max(300).nullable().optional(),
    instanceId: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .strict();

const deliveryBodySchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("session"),
      sessionName: z.string().trim().min(1).max(200),
      chat: chatSchema.nullable().optional(),
      // Accepted and ignored: the installation is always the authenticated one.
      installationId: z.unknown().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("none") }).strict(),
]);

/**
 * The delivery target of a new run from the body's `delivery`. The
 * installation always comes from the authenticated installation, never from
 * the body. A task run delivers where its task lives (its origin). Without a
 * delivery (the Console UI, MCP) a run delivers nowhere. Throws
 * `validation_failed` on a malformed value or a session delivery without an
 * authenticated installation.
 */
export function parseRunDelivery(
  ctx: CloudContext,
  raw: unknown,
  trigger: CloudRunTrigger,
  origin: Record<string, unknown> | null,
): CloudDelivery | null {
  if (trigger === "task") {
    const installationId = typeof origin?.installationId === "string" ? origin.installationId : null;
    const sessionName = typeof origin?.sessionName === "string" ? origin.sessionName : null;
    return installationId && sessionName ? { kind: "session", installationId, sessionName } : NONE;
  }
  return parseDeliveryInput(ctx, raw) ?? NONE;
}

/** A `delivery` field of a body (runs, schedules), or null when absent. */
export function parseDeliveryInput(ctx: CloudContext, raw: unknown): CloudDelivery | null {
  if (raw === undefined || raw === null) return null;
  const parsed = deliveryBodySchema.safeParse(raw);
  if (!parsed.success) {
    throw cloudError("validation_failed", 'delivery is { kind: "session", sessionName, chat? } or { kind: "none" }.', {
      issues: parsed.error.issues.slice(0, 10).map((issue) => ({ path: ["delivery", ...issue.path].join("."), message: issue.message })),
    });
  }
  if (parsed.data.kind === "none") return NONE;
  if (ctx.surface !== "cli" || !ctx.localInstallationId) {
    throw cloudError("validation_failed", "A session delivery comes from a logged-in local installation (ravi login).");
  }
  const chat = parsed.data.chat;
  return {
    kind: "session",
    installationId: ctx.localInstallationId,
    sessionName: parsed.data.sessionName,
    ...(chat
      ? { chat: { channel: chat.channel, chatId: chat.chatId, threadId: chat.threadId ?? null, instanceId: chat.instanceId ?? null } }
      : {}),
  };
}

/** A Page chat run (operation surface `page_chat`) delivers its result into the room it was asked in. */
export function pageRoomDelivery(actor: { surface: string; roomId?: string | null; site: { id: string } | null }): CloudDelivery | undefined {
  if (actor.surface !== "page_chat" || !actor.roomId || !actor.site) return undefined;
  return { kind: "page_room", roomId: actor.roomId, siteId: actor.site.id };
}

/** The stored delivery of a run, schedule or trigger; null when absent or malformed. */
export function readDelivery(raw: unknown): CloudDelivery | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.kind === "none") return NONE;
  if (value.kind === "session" && typeof value.installationId === "string") return value as CloudDelivery;
  if (value.kind === "page_room" && typeof value.roomId === "string" && typeof value.siteId === "string") return value as CloudDelivery;
  return null;
}

/**
 * Whether a delivery installation may receive this run's content: an active
 * installation of the run's organization whose person is an active member who
 * can see the run (its actor, its starter, or an owner or admin). An
 * installation that belongs to the organization, not a person, never does.
 */
export async function installationMaySeeRun(run: Pick<CloudRunRow, "organizationId" | "actorUserId" | "requestedByUserId">, installationId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(installationId)) return false;
  const [installation] = await db
    .select({
      userId: schema.localInstallations.userId,
      organizationId: schema.localInstallations.organizationId,
      status: schema.localInstallations.status,
      revokedAt: schema.localInstallations.revokedAt,
    })
    .from(schema.localInstallations)
    .where(eq(schema.localInstallations.id, installationId))
    .limit(1);
  if (!installation || installation.organizationId !== run.organizationId || installation.status !== "active" || installation.revokedAt) return false;
  // An organization-owned installation (no person) never receives a person's run.
  if (!installation.userId) return false;
  const role = await activeMemberRole(run.organizationId, installation.userId);
  if (role === null) return false;
  return canSeeCloudRun({ user: { id: installation.userId }, organization: { id: run.organizationId }, membership: { role } }, run);
}

/**
 * One inbox event to the run's delivery installation (`session` deliveries
 * only), with the payload every delivery event carries (`delivery`, `runId`,
 * `agentName`, `projectId`). Returns the item id, or null when the run has no
 * such delivery or the installation may not see the run.
 */
export async function recordRunDeliveryEvent(input: {
  run: CloudRunRow;
  deps: Pick<ResolvedCloudDeps, "consoleOrigin">;
  agentName: string;
  eventType: string;
  severity: "info" | "success" | "warning" | "error" | "action_required";
  title: string;
  summary: string;
  sourceId: string;
  dedupeKey: string;
  payload: JsonRecord;
  occurredAt: Date;
  url?: string;
}): Promise<string | null> {
  const delivery = readDelivery(input.run.deliveryJson);
  if (delivery?.kind !== "session" || !delivery.installationId) return null;
  if (!(await installationMaySeeRun(input.run, delivery.installationId))) return null;
  const url = input.url ?? (await runUrl(input.deps, input.run));
  const item = await recordAgentInboxItem({
    organizationId: input.run.organizationId,
    projectId: input.run.projectId,
    sourceType: "cloud_agents",
    sourceId: input.sourceId,
    eventType: input.eventType,
    category: "cloud_agents",
    severity: input.severity,
    // Results, questions and tool inputs are content the run's person may see.
    sensitivity: "customer_data",
    title: input.title.slice(0, 200),
    summary: input.summary.slice(0, 1000),
    actorType: "system",
    actorId: null,
    targetType: AGENT_INBOX_TARGET_LOCAL_INSTALLATION,
    targetId: delivery.installationId,
    dedupeKey: input.dedupeKey,
    payloadJson: {
      ...input.payload,
      delivery: delivery as unknown as JsonRecord,
      runId: input.run.id,
      agentName: input.agentName,
      projectId: input.run.projectId,
      url,
    },
    linksJson: { runUrl: url },
    occurredAt: input.occurredAt,
  });
  return item?.id ?? null;
}

/** A run's cost in US$ (cents) and R$ at the known rate (null without one). */
export function runCost(run: Pick<CloudRunRow, "costUsdMicros">, deps: Pick<ResolvedCloudDeps, "env">) {
  const costUsd = Math.round(run.costUsdMicros / 10_000) / 100;
  return { costUsd, costBrl: usdToBrl(costUsd, cloudFx(deps.env)) };
}

export function truncateText(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** On a terminal status: the result to the delivery installation or the page room. Never throws. */
export async function deliverRunResult(run: CloudRunRow, deps: ResolvedCloudDeps, agentName: string): Promise<void> {
  try {
    const delivery = readDelivery(run.deliveryJson);
    if (!delivery || delivery.kind === "none") return;
    // A task run's result reaches its task through the task watcher (origin `delivery`).
    if (delivery.kind === "session" && run.trigger === "task") return;
    const status = run.status as CloudRunStatus;
    const result = runResultText(run, deps);
    const { costUsd, costBrl } = runCost(run, deps);
    const url = await runUrl(deps, run);
    if (delivery.kind === "page_room") {
      await postResultInRoom(run, delivery, { agentName, status, result, costUsd, costBrl, url });
      return;
    }
    const outputs = await runOutputs(run, deps);
    const endedAt = run.endedAt ?? deps.now();
    await recordRunDeliveryEvent({
      run,
      deps,
      agentName,
      eventType: "cloud_agents.run.result",
      severity: STATUS_SEVERITY[status] ?? "info",
      title: `Cloud run of ${agentName} ${STATUS_WORDS[status] ?? "ended"}`,
      summary: costSummary(costUsd, costBrl),
      sourceId: run.id,
      dedupeKey: await resultDedupeKey(run, endedAt),
      payload: {
        status,
        costUsd,
        costBrl,
        result: result === null ? null : truncateText(result, CLOUD_RESULT_MAX_CHARS),
        outputs: outputs as unknown as JsonRecord[],
        endedAt: endedAt.toISOString(),
        error: run.errorCode ? { code: run.errorCode, message: (run.errorMessage ?? "").slice(0, 500) } : null,
      },
      occurredAt: endedAt,
      url,
    });
  } catch (error) {
    console.error("cloud agents result delivery failed", { runId: run.id, message: error instanceof Error ? error.message : "unknown" });
  }
}

const STATUS_SEVERITY: Partial<Record<CloudRunStatus, "success" | "info" | "warning" | "error">> = {
  completed: "success",
  stopped: "info",
  budget_exceeded: "warning",
  failed: "error",
};

const STATUS_WORDS: Partial<Record<CloudRunStatus, string>> = {
  completed: "finished",
  stopped: "was stopped",
  budget_exceeded: "reached its budget",
  failed: "failed",
};

function costSummary(costUsd: number, costBrl: number | null) {
  return costBrl === null ? `Cost: US$ ${costUsd.toFixed(2)}.` : `Cost: US$ ${costUsd.toFixed(2)} (R$ ${costBrl.toFixed(2)}).`;
}

function runResultText(run: CloudRunRow, deps: ResolvedCloudDeps) {
  if (!run.resultEncrypted) return null;
  try {
    return deps.codec.decrypt(run.resultEncrypted, { organizationId: run.organizationId, purpose: "result", recordId: run.id });
  } catch {
    return null;
  }
}

/**
 * `cloud_agents:run:<id>:result` for the run's first result. A completed run a
 * follow-up reopened ends again with a new result: that one is keyed by its
 * end time, so it is delivered too.
 */
async function resultDedupeKey(run: CloudRunRow, endedAt: Date) {
  const base = `cloud_agents:run:${run.id}:result`;
  const [existing] = await db
    .select({ payload: schema.agentInboxItems.payloadJson })
    .from(schema.agentInboxItems)
    .where(and(eq(schema.agentInboxItems.organizationId, run.organizationId), eq(schema.agentInboxItems.dedupeKey, base)))
    .limit(1);
  if (!existing || (existing.payload as { endedAt?: unknown }).endedAt === endedAt.toISOString()) return base;
  return `${base}:${endedAt.getTime()}`;
}

async function runOutputs(run: CloudRunRow, deps: ResolvedCloudDeps): Promise<CloudRunOutput[]> {
  if (!run.providerSessionId || run.providerDeletedAt) return [];
  try {
    const { provider } = await organizationProvider(run.organizationId, deps, billingModeOf(run));
    const outputs = await callProvider(run.organizationId, deps, () => provider.listOutputs(run.providerSessionId!));
    return outputs.slice(0, 50).map((output) => ({ id: output.id, name: output.name, size: output.size }));
  } catch {
    return [];
  }
}

/**
 * The result in the Pages chat room the run was asked in. A private room of
 * the run's person quotes the result; a shared room only says how the run
 * ended, its cost and where to read it, since the run acted with that one
 * person's access.
 */
async function postResultInRoom(
  run: CloudRunRow,
  delivery: CloudDelivery,
  view: { agentName: string; status: CloudRunStatus; result: string | null; costUsd: number; costBrl: number | null; url: string },
) {
  const { postAssistantMessageIntoRoom } = await import("@/server/console/pages/chat-rooms/service");
  await postAssistantMessageIntoRoom({
    roomId: delivery.roomId!,
    siteId: delivery.siteId!,
    compose: (room) => {
      const quote = room.kind === "private" && room.ownerUserId !== null && room.ownerUserId === run.actorUserId && view.result;
      const lines = [`Cloud run of ${view.agentName} ${STATUS_WORDS[view.status] ?? "ended"}.`];
      if (quote) {
        lines.push(
          "",
          truncateText(view.result!, ROOM_RESULT_MAX_CHARS)
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n"),
        );
      }
      lines.push("", costSummary(view.costUsd, view.costBrl), `Run: ${view.url}`);
      return lines.join("\n");
    },
  });
}

/** How the OSS recognizes the run's person among its linked contacts. */
export async function actorContact(userId: string): Promise<{ email?: string; name: string }> {
  const [user] = await db
    .select({ displayName: schema.users.displayName, primaryEmail: schema.users.primaryEmail })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  return { ...(user?.primaryEmail ? { email: user.primaryEmail } : {}), name: personName(user?.displayName, user?.primaryEmail) };
}
