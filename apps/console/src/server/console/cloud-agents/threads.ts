// Thread = run (F3): a Slack thread or WhatsApp group bound to a run.
//
//   GET  runs/by-thread?key=          -> { run }
//   POST runs/by-thread/messages      { key, text } -> { run }
//
// The OSS builds the key when it starts a run with `--bind-thread`; a key is
// bound to at most one active run of an organization (partial unique index
// on `cloud_agent_runs.thread_key`). Only the installation that delivers the
// run (or started it) finds it by its key. Every status change of a bound run
// is sent to that installation as `cloud_agents.run.thread` for the run card.

import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import { db, schema } from "@/server/db";

import { assertCloudAgentsEnabled, type CloudContext, type ResolvedCloudDeps } from "./access";
import { readDelivery, recordRunDeliveryEvent, runCost, truncateText } from "./delivery";
import { cloudError } from "./errors";
import type { CloudRoute } from "./extensions";
import { type CloudRunRow, loadRunForCaller } from "./lifecycle";
import { sendCloudRunMessage, serializeRunById } from "./runs";
import { CLOUD_ACTIVE_RUN_STATUSES, type CloudRunStatus } from "./types";

/**
 * `slack:<instanceId>:<channelId>:<threadTs>` or `whatsapp:<instanceId>:<groupId>`.
 * Instance ids are the OSS instance names or ids; Slack channel ids are upper
 * case; thread timestamps are `<seconds>.<micros>`; WhatsApp group ids are
 * digits (older groups `<creator>-<seconds>`), with or without `@g.us`.
 */
const THREAD_KEY_PATTERN =
  /^(?:slack:[A-Za-z0-9][A-Za-z0-9._-]{0,127}:[A-Z0-9]{2,40}:\d{9,12}\.\d{1,9}|whatsapp:[A-Za-z0-9][A-Za-z0-9._-]{0,127}:\d{5,40}(?:-\d{1,20})?(?:@g\.us)?)$/;
const THREAD_KEY_MAX = 300;
const SUMMARY_MAX = 500;
const MAX_MESSAGE_CHARS = 100_000;

const messageBodySchema = z.object({ key: z.string().min(1).max(THREAD_KEY_MAX), text: z.string().min(1).max(MAX_MESSAGE_CHARS) }).strict();

export const threadRoutes: CloudRoute = async (ctx, method, segments, body, query) => {
  const [group, id, action, ...rest] = segments;
  if (group !== "runs" || id !== "by-thread" || rest.length > 0) return null;
  if (!action && method === "GET") {
    const run = await boundRunForCaller(ctx, query.get("key"));
    return { kind: "json", status: 200, payload: { run } };
  }
  if (action === "messages" && method === "POST") {
    const parsed = messageBodySchema.safeParse(body);
    if (!parsed.success) throw cloudError("validation_failed", "Send { key, text }.");
    const deps = await assertCloudAgentsEnabled(ctx);
    const row = await findBoundRun(ctx, deps, parsed.data.key);
    return { kind: "json", status: 200, payload: await sendCloudRunMessage(ctx, row.id, { text: parsed.data.text }) };
  }
  throw cloudError("not_found", "Unknown cloud agents route.");
};

/** The thread key of a new run, or null. Throws `validation_failed` on a malformed key. */
export function parseThreadKey(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.length > THREAD_KEY_MAX || !THREAD_KEY_PATTERN.test(raw)) {
    throw cloudError("validation_failed", "threadKey is slack:<instanceId>:<channelId>:<threadTs> or whatsapp:<instanceId>:<groupId>.");
  }
  return raw;
}

async function boundRunForCaller(ctx: CloudContext, key: string | null) {
  const deps = await assertCloudAgentsEnabled(ctx);
  const row = await findBoundRun(ctx, deps, key);
  return serializeRunById(deps, row.id, { outputs: false });
}

/**
 * The run bound to `key` that still follows the conversation: an active run,
 * else the latest completed one that can still take a follow-up. Scoped to
 * the caller's organization and installation; the caller must see the run.
 */
async function findBoundRun(ctx: CloudContext, deps: ResolvedCloudDeps, rawKey: unknown): Promise<CloudRunRow> {
  const key = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!key || !THREAD_KEY_PATTERN.test(key) || key.length > THREAD_KEY_MAX) {
    throw cloudError("validation_failed", "key is slack:<instanceId>:<channelId>:<threadTs> or whatsapp:<instanceId>:<groupId>.");
  }
  if (ctx.surface !== "cli" || !ctx.localInstallationId) {
    throw cloudError("validation_failed", "Thread lookups come from a logged-in local installation (ravi login).");
  }
  const now = deps.now();
  const followable = [...CLOUD_ACTIVE_RUN_STATUSES, "completed"];
  const [row] = await db
    .select()
    .from(schema.cloudAgentRuns)
    .where(
      and(
        eq(schema.cloudAgentRuns.organizationId, ctx.workspace.organization.id),
        eq(schema.cloudAgentRuns.threadKey, key),
        inArray(schema.cloudAgentRuns.status, followable),
        isNull(schema.cloudAgentRuns.providerDeletedAt),
        sql`${schema.cloudAgentRuns.hardEndAt} > ${now.toISOString()}::timestamptz`,
        or(
          sql`${schema.cloudAgentRuns.deliveryJson} ->> 'installationId' = ${ctx.localInstallationId}`,
          sql`${schema.cloudAgentRuns.originJson} ->> 'installationId' = ${ctx.localInstallationId}`,
        ),
      ),
    )
    .orderBy(sql`${schema.cloudAgentRuns.status} = 'completed'`, desc(schema.cloudAgentRuns.startedAt))
    .limit(1);
  if (!row) throw cloudError("not_found", "No run follows this conversation.");
  // The caller's own read rules (the same as `GET runs/<id>`).
  await loadRunForCaller(ctx, row.id, "read");
  return row;
}

/**
 * A bound run changed status: the card update to its delivery installation,
 * once per status change (keyed by the row's `updated_at`). Never throws.
 */
export async function emitRunThreadUpdate(run: CloudRunRow, deps: ResolvedCloudDeps): Promise<void> {
  if (!run.threadKey) return;
  try {
    const delivery = readDelivery(run.deliveryJson);
    if (delivery?.kind !== "session") return;
    const [agent] = await db.select({ name: schema.cloudAgents.name }).from(schema.cloudAgents).where(eq(schema.cloudAgents.id, run.agentId)).limit(1);
    const agentName = agent?.name ?? "agent";
    const status = run.status as CloudRunStatus;
    const { costUsd, costBrl } = runCost(run, deps);
    await recordRunDeliveryEvent({
      run,
      deps,
      agentName,
      eventType: "cloud_agents.run.thread",
      severity: status === "waiting_approval" || status === "waiting_input" ? "action_required" : "info",
      title: `Cloud run of ${agentName}: ${status.replace(/_/g, " ")}`,
      summary: `Status: ${status}.`,
      sourceId: run.id,
      dedupeKey: `cloud_agents:run:${run.id}:thread:${status}:${run.updatedAt.getTime()}`,
      payload: { threadKey: run.threadKey, status, summary: await threadSummary(run, deps, status), costUsd, costBrl },
      occurredAt: run.updatedAt,
    });
  } catch (error) {
    console.error("cloud agents thread update failed", { runId: run.id, message: error instanceof Error ? error.message : "unknown" });
  }
}

/** One short line for the run card: the result, the error, or what the run waits on. */
async function threadSummary(run: CloudRunRow, deps: ResolvedCloudDeps, status: CloudRunStatus) {
  if (status === "waiting_approval") {
    const pending = await db
      .select({ tool: schema.cloudAgentApprovals.toolName })
      .from(schema.cloudAgentApprovals)
      .where(and(eq(schema.cloudAgentApprovals.runId, run.id), eq(schema.cloudAgentApprovals.status, "pending")));
    return pending.length > 0 ? `Waiting for approval: ${pending.map((entry) => entry.tool).join(", ")}`.slice(0, SUMMARY_MAX) : "Waiting for approval.";
  }
  if (status === "waiting_input") {
    const [question] = await db
      .select({ id: schema.cloudAgentQuestions.id, question: schema.cloudAgentQuestions.questionEncrypted, organizationId: schema.cloudAgentQuestions.organizationId })
      .from(schema.cloudAgentQuestions)
      .where(and(eq(schema.cloudAgentQuestions.runId, run.id), eq(schema.cloudAgentQuestions.status, "pending")))
      .orderBy(schema.cloudAgentQuestions.createdAt)
      .limit(1);
    if (!question) return "Waiting for an answer.";
    try {
      const text = deps.codec.decrypt(question.question, { organizationId: question.organizationId, purpose: "question", recordId: question.id });
      return truncateText(`Waiting for an answer: ${text}`, SUMMARY_MAX);
    } catch {
      return "Waiting for an answer.";
    }
  }
  if (status === "failed" || status === "budget_exceeded") return truncateText(run.errorMessage ?? status.replace(/_/g, " "), SUMMARY_MAX);
  if (status === "completed" && run.resultEncrypted) {
    try {
      return truncateText(deps.codec.decrypt(run.resultEncrypted, { organizationId: run.organizationId, purpose: "result", recordId: run.id }), SUMMARY_MAX);
    } catch {
      return "Completed.";
    }
  }
  return status === "stopped" ? "Stopped." : status === "completed" ? "Completed." : "Running.";
}
