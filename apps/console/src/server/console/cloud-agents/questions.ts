// ask_human (F1): the agent's questions to the run's person, their answers and
// their 24-hour expiry.
//
//   POST runs/<id>/questions/<questionId>   { answer } -> { run }
//
// The agent calls the custom tool `ask_human` ({ question, options? }); the
// provider session idles on it (`requires_action`) until Ravi answers it. A
// question waits for the run's person: an answer goes back as the tool's
// result and the run runs again. While a run waits for an answer it takes no
// follow-up message (answer the question instead). After 24 hours the agent
// is told nobody answered and carries on.

import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, lt } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { isUuidRef } from "@/server/console/ref";
import { db, schema } from "@/server/db";

import { assertCloudAgentsEnabled, type CloudContext, type ResolvedCloudDeps } from "./access";
import { billingModeOf, callProvider, organizationProvider } from "./credential";
import { actorContact, recordRunDeliveryEvent } from "./delivery";
import { personName } from "./deploy";
import { cloudError } from "./errors";
import type { CloudRoute, CloudRunEventsPage } from "./extensions";
import { activeRunWhere, type CloudRunRow, isActiveStatus, loadRunForCaller, mirrorTraceEvents, readSyncState, runUrl, writeSyncState } from "./lifecycle";
import { notifyCloudActor, recordCloudAudit } from "./records";
import { serializeRunById } from "./runs";
import { emitRunThreadUpdate } from "./threads";
import type { CloudQuestion, CloudRun } from "./types";
import { roleAllows } from "@/server/console/authorization";

export const ASK_HUMAN_TOOL = "ask_human";
export const CLOUD_QUESTION_TTL_MS = 24 * 60 * 60_000;
export const CLOUD_QUESTION_MAX_CHARS = 4_000;
export const CLOUD_QUESTION_MAX_OPTIONS = 6;
const OPTION_MAX_CHARS = 200;
const ANSWER_MAX_CHARS = 4_000;
const EXPIRED_ANSWER = "Nobody answered in Ravi within 24 hours; continue without it.";
const INVALID_CALL = 'ask_human takes { "question": string, "options"?: string[] (at most 6) }. Ask again with a question.';
const EXPIRE_BATCH = 50;

const answerSchema = z.object({ answer: z.string().trim().min(1).max(ANSWER_MAX_CHARS) }).strict();

export const questionRoutes: CloudRoute = async (ctx, method, segments, body) => {
  const [group, id, action, questionId, ...rest] = segments;
  if (group !== "runs" || !id || action !== "questions" || !questionId || rest.length > 0 || method !== "POST") return null;
  return { kind: "json", status: 200, payload: await answerCloudQuestion(ctx, id, questionId, body) };
};

/** An `ask_human` input as Ravi keeps it, or null when the call is malformed. */
export function parseAskHumanInput(input: unknown): { question: string; options: string[] } | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const question = typeof record.question === "string" ? record.question.trim() : "";
  if (!question) return null;
  const rawOptions = record.options === undefined || record.options === null ? [] : record.options;
  if (!Array.isArray(rawOptions)) return null;
  const options = rawOptions
    .filter((option): option is string => typeof option === "string" && option.trim().length > 0)
    .slice(0, CLOUD_QUESTION_MAX_OPTIONS)
    .map((option) => option.trim().slice(0, OPTION_MAX_CHARS));
  return { question: question.slice(0, CLOUD_QUESTION_MAX_CHARS), options };
}

/**
 * Records `ask_human` calls of one sync page as questions, moves the run to
 * `waiting_input` and notifies the person (their inbox) and the run's
 * delivery installation. A malformed call is answered at once with an error,
 * so the session never waits on a question nobody can read.
 */
export async function handleQuestionEvents(page: CloudRunEventsPage): Promise<void> {
  const { run, deps, provider, agentName } = page;
  const calls = page.events.filter((event) => event.kind === "custom_tool_use" && event.tool === ASK_HUMAN_TOOL);
  if (calls.length === 0 || !run.providerSessionId) return;
  const now = deps.now();
  const values: (typeof schema.cloudAgentQuestions.$inferInsert)[] = [];
  const parsedById = new Map<string, { question: string; options: string[] }>();
  for (const event of calls) {
    if (event.kind !== "custom_tool_use") continue;
    const parsed = parseAskHumanInput(event.input);
    if (!parsed) {
      await callProvider(run.organizationId, deps, () =>
        provider.answerCustomTool(run.providerSessionId!, event.id, { text: INVALID_CALL, isError: true }),
      ).catch(() => undefined);
      continue;
    }
    const id = randomUUID();
    parsedById.set(id, parsed);
    values.push({
      id,
      runId: run.id,
      organizationId: run.organizationId,
      providerEventId: event.id,
      questionEncrypted: deps.codec.encrypt(parsed.question, { organizationId: run.organizationId, purpose: "question", recordId: id }),
      optionsJson: parsed.options,
      status: "pending",
      expiresAt: new Date(now.getTime() + CLOUD_QUESTION_TTL_MS),
    });
  }
  if (values.length === 0) return;
  // A sync that read these events before (same provider event) inserts nothing.
  const rows = await db.insert(schema.cloudAgentQuestions).values(values).onConflictDoNothing().returning();
  if (rows.length === 0) return;

  // Approvals keep their own status; a running run now waits for the answer.
  const [waiting] = await db
    .update(schema.cloudAgentRuns)
    .set({ status: "waiting_input", updatedAt: now })
    .where(and(activeRunWhere(run.id), inArray(schema.cloudAgentRuns.status, ["starting", "running"])))
    .returning();
  const current = waiting ?? run;
  const url = await runUrl(deps, run);
  const person = await actorContact(run.actorUserId);
  for (const question of rows) {
    const parsed = parsedById.get(question.id)!;
    const inboxItemId = await notifyCloudActor({
      organizationId: run.organizationId,
      projectId: run.projectId,
      userId: run.actorUserId,
      eventType: "cloud_agents.question.asked",
      severity: "action_required",
      title: `${agentName} asks you a question`,
      summary: "A cloud run is waiting for your answer. Without one in 24 hours it continues on its own.",
      sourceId: question.id,
      dedupeKey: `cloud_agents:question:${question.id}:asked`,
      url,
      payload: { runId: run.id, questionId: question.id },
      occurredAt: now,
    });
    if (inboxItemId) await db.update(schema.cloudAgentQuestions).set({ inboxItemId }).where(eq(schema.cloudAgentQuestions.id, question.id));
    await recordRunDeliveryEvent({
      run: current,
      deps,
      agentName,
      eventType: "cloud_agents.question.asked",
      severity: "action_required",
      title: `${agentName} asks ${person.name} a question`,
      summary: parsed.question,
      sourceId: question.id,
      dedupeKey: `cloud_agents:question:${question.id}:delivery`,
      payload: {
        questionId: question.id,
        question: parsed.question,
        options: parsed.options,
        actorUserId: run.actorUserId,
        actorContact: person,
        expiresAt: question.expiresAt.toISOString(),
      },
      occurredAt: now,
      url,
    });
  }
  if (waiting) await emitRunThreadUpdate(waiting, deps);
}

export async function pendingQuestionCount(runId: string): Promise<number> {
  const rows = await db
    .select({ id: schema.cloudAgentQuestions.id })
    .from(schema.cloudAgentQuestions)
    .where(and(eq(schema.cloudAgentQuestions.runId, runId), eq(schema.cloudAgentQuestions.status, "pending")));
  return rows.length;
}

/** The oldest open question of a run, or null. */
export async function openQuestionId(runId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: schema.cloudAgentQuestions.id })
    .from(schema.cloudAgentQuestions)
    .where(and(eq(schema.cloudAgentQuestions.runId, runId), eq(schema.cloudAgentQuestions.status, "pending")))
    .orderBy(asc(schema.cloudAgentQuestions.createdAt))
    .limit(1);
  return row?.id ?? null;
}

/**
 * The run's person answers one open question. Only the person the run acts
 * for answers, or an organization owner or admin on the Console UI. The
 * answer is claimed, then sent to the provider; a provider failure reopens
 * the question. With no question left the run runs again.
 */
export async function answerCloudQuestion(ctx: CloudContext, runId: string, questionId: string, body: unknown): Promise<{ run: CloudRun }> {
  const deps = await assertCloudAgentsEnabled(ctx);
  const parsed = answerSchema.safeParse(body);
  if (!parsed.success) throw cloudError("validation_failed", `Send { answer } (1 to ${ANSWER_MAX_CHARS} characters).`);
  const { run } = await loadRunForCaller(ctx, runId, "write");
  const me = ctx.workspace.user.id;
  const override = ctx.surface === "console" && roleAllows(ctx.workspace.membership.role, "organization.cloud_agents.manage");
  if (run.actorUserId !== me && !override) {
    throw cloudError("forbidden", "Only the person this run acts for answers its questions (an owner or admin may in the Console).");
  }
  if (!isUuidRef(questionId)) throw cloudError("not_found", "Question not found.");
  const [question] = await db
    .select()
    .from(schema.cloudAgentQuestions)
    .where(and(eq(schema.cloudAgentQuestions.id, questionId), eq(schema.cloudAgentQuestions.runId, run.id)))
    .limit(1);
  if (!question) throw cloudError("not_found", "Question not found.");
  if (question.status !== "pending") throw cloudError("cloud_question_not_open", `This question is already ${question.status}.`);
  if (!isActiveStatus(run.status) || !run.providerSessionId) throw cloudError("cloud_question_not_open", "The run has ended.");

  const now = deps.now();
  const [claimed] = await db
    .update(schema.cloudAgentQuestions)
    .set({
      status: "answered",
      answerEncrypted: deps.codec.encrypt(parsed.data.answer, { organizationId: run.organizationId, purpose: "question_answer", recordId: question.id }),
      answeredByUserId: me,
      answeredAt: now,
      updatedAt: now,
    })
    .where(and(eq(schema.cloudAgentQuestions.id, question.id), eq(schema.cloudAgentQuestions.status, "pending")))
    .returning();
  if (!claimed) throw cloudError("cloud_question_not_open", "This question was answered meanwhile.");
  try {
    const { provider } = await organizationProvider(run.organizationId, deps, billingModeOf(run));
    await callProvider(run.organizationId, deps, () => provider.answerCustomTool(run.providerSessionId!, question.providerEventId, { text: parsed.data.answer }));
  } catch (error) {
    await db
      .update(schema.cloudAgentQuestions)
      .set({ status: "pending", answerEncrypted: null, answeredByUserId: null, answeredAt: null, updatedAt: deps.now() })
      .where(and(eq(schema.cloudAgentQuestions.id, question.id), eq(schema.cloudAgentQuestions.status, "answered")));
    throw error;
  }

  await recordCloudAudit({
    organizationId: run.organizationId,
    projectId: run.projectId,
    actorType: ctx.surface === "cli" ? "cli" : "user",
    actorId: me,
    action: "cloud_agents.question.answered",
    targetType: "cloud_agent_question",
    targetId: question.id,
    requestId: ctx.requestId,
    after: { runId: run.id, onBehalf: run.actorUserId !== me },
  });
  await mirrorTraceEvents(run, [{ sourceEventId: `question:${question.id}:answered`, at: now, type: "question", status: "answered" }]);
  await resumeWhenAnswered(run, deps);
  return { run: await serializeRunById(deps, run.id, { outputs: false }) };
}

/**
 * Back to running once no question is open. The last session status sync saw
 * (idle on the question) is forgotten, so it never reads as the answer lost.
 */
async function resumeWhenAnswered(run: CloudRunRow, deps: ResolvedCloudDeps) {
  if ((await pendingQuestionCount(run.id)) > 0) return;
  const [current] = await db.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.id, run.id)).limit(1);
  if (!current || current.status !== "waiting_input") return;
  const [resumed] = await db
    .update(schema.cloudAgentRuns)
    .set({ status: "running", eventCursor: writeSyncState({ ...readSyncState(current.eventCursor), last: null }), updatedAt: deps.now() })
    .where(and(eq(schema.cloudAgentRuns.id, run.id), eq(schema.cloudAgentRuns.status, "waiting_input")))
    .returning();
  if (resumed) await emitRunThreadUpdate(resumed, deps);
}

/**
 * Tick: questions open for 24 hours expire; the agent is told nobody answered
 * and continues. Returns how many expired.
 */
export async function expireCloudQuestions(deps: ResolvedCloudDeps, limit = EXPIRE_BATCH): Promise<number> {
  const now = deps.now();
  const expired = await db
    .update(schema.cloudAgentQuestions)
    // `answered_at` is when the agent got its answer, here the expiry notice.
    .set({ status: "expired", answeredAt: now, updatedAt: now })
    .where(
      inArray(
        schema.cloudAgentQuestions.id,
        db
          .select({ id: schema.cloudAgentQuestions.id })
          .from(schema.cloudAgentQuestions)
          .where(and(eq(schema.cloudAgentQuestions.status, "pending"), lt(schema.cloudAgentQuestions.expiresAt, now)))
          .limit(limit),
      ),
    )
    .returning();
  for (const question of expired) {
    const [run] = await db.select().from(schema.cloudAgentRuns).where(eq(schema.cloudAgentRuns.id, question.runId)).limit(1);
    if (!run?.providerSessionId || !isActiveStatus(run.status)) continue;
    try {
      const { provider } = await organizationProvider(run.organizationId, deps, billingModeOf(run));
      await callProvider(run.organizationId, deps, () => provider.answerCustomTool(run.providerSessionId!, question.providerEventId, { text: EXPIRED_ANSWER }));
    } catch {
      // No usable key or the provider failed: the run's next sync records the provider's state.
      continue;
    }
    await mirrorTraceEvents(run, [{ sourceEventId: `question:${question.id}:expired`, at: now, type: "question", status: "expired" }]);
    await resumeWhenAnswered(run, deps);
  }
  return expired.length;
}

/** The questions of runs, oldest first, keyed by run id (answers decrypted for those who may read the run). */
export async function listRunQuestions(deps: ResolvedCloudDeps, runIds: readonly string[]): Promise<Map<string, CloudQuestion[]>> {
  const byRun = new Map<string, CloudQuestion[]>();
  if (runIds.length === 0) return byRun;
  const answerer = alias(schema.users, "cloud_question_answerer");
  const rows = await db
    .select({ question: schema.cloudAgentQuestions, answererName: answerer.displayName, answererEmail: answerer.primaryEmail })
    .from(schema.cloudAgentQuestions)
    .leftJoin(answerer, eq(answerer.id, schema.cloudAgentQuestions.answeredByUserId))
    .where(inArray(schema.cloudAgentQuestions.runId, [...runIds]))
    .orderBy(asc(schema.cloudAgentQuestions.createdAt));
  for (const { question, answererName, answererEmail } of rows) {
    const decrypt = (value: string | null, purpose: "question" | "question_answer") => {
      if (!value) return null;
      try {
        return deps.codec.decrypt(value, { organizationId: question.organizationId, purpose, recordId: question.id });
      } catch {
        return null;
      }
    };
    const list = byRun.get(question.runId) ?? [];
    list.push({
      id: question.id,
      question: decrypt(question.questionEncrypted, "question") ?? "",
      options: Array.isArray(question.optionsJson) ? question.optionsJson.filter((option): option is string => typeof option === "string") : [],
      status: question.status as CloudQuestion["status"],
      answer: question.status === "expired" ? null : decrypt(question.answerEncrypted, "question_answer"),
      askedAt: question.createdAt.toISOString(),
      answeredAt: question.answeredAt?.toISOString() ?? null,
      answeredBy: question.answeredByUserId ? { id: question.answeredByUserId, name: personName(answererName, answererEmail) } : null,
    });
    byRun.set(question.runId, list);
  }
  return byRun;
}
