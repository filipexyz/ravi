// Outcomes (F2): a rubric the provider's grader iterates against, from the
// definition or the run start, with results mirrored to the trace.
//
// The person's prompt goes first as a message and the outcome right after it:
// the rubric is worded generally, so the request itself has to arrive as the
// message. Each `outcome` event updates `outcome_json`; the run still ends at
// the provider's `end_turn` idle, which only comes once the loop is over
// (satisfied, failed, max iterations reached or interrupted).

import { eq } from "drizzle-orm";

import { db, schema } from "@/server/db";
import type { JsonRecord } from "@/server/db/schema";

import { callProvider } from "./credential";
import type { CloudAgentConfig } from "./deploy";
import { CloudDefinitionError, type CloudOutcome, parseOutcome } from "@/server/console/library/definition";
import { cloudError } from "./errors";
import type { CloudRunEventsPage, CloudRunLaunch } from "./extensions";
import type { CloudRunOutcome } from "./types";

export const CLOUD_OUTCOME_DESCRIPTION = "The deliverable the person asked for in the message above.";
const FEEDBACK_MAX = 2000;

/**
 * The run's outcome: the body's, else the definition's, else none. A body
 * outcome without `maxIterations` keeps the definition's. Throws
 * `validation_failed`.
 */
export function parseRunOutcome(raw: unknown, config: CloudAgentConfig): CloudOutcome | null {
  const fallback = config.outcome ?? null;
  if (raw === undefined || raw === null) return fallback;
  let parsed: CloudOutcome;
  try {
    parsed = parseOutcome(raw, "outcome");
  } catch (error) {
    if (error instanceof CloudDefinitionError) throw cloudError("validation_failed", error.message);
    throw error;
  }
  const given = (raw as Record<string, unknown>).maxIterations !== undefined;
  return { rubric: parsed.rubric, maxIterations: given ? parsed.maxIterations : (fallback?.maxIterations ?? parsed.maxIterations) };
}

/** Sends the outcome after the first message. */
export async function defineRunOutcome(launch: CloudRunLaunch, sessionId: string, outcome: CloudOutcome): Promise<void> {
  if (!launch.provider.capabilities.outcomes) {
    throw cloudError("cloud_agent_provider_unsupported", "This agent's provider does not grade outcomes.", { reason: "outcomes" });
  }
  await callProvider(launch.run.organizationId, launch.deps, () =>
    launch.provider.defineOutcome(sessionId, {
      description: CLOUD_OUTCOME_DESCRIPTION,
      rubric: outcome.rubric,
      maxIterations: outcome.maxIterations,
    }),
  );
}

/** Saves outcome evaluations of one sync page in `outcome_json`. */
export async function handleOutcomeEvents(page: CloudRunEventsPage): Promise<void> {
  const evaluations = page.events.filter((event) => event.kind === "outcome");
  if (evaluations.length === 0) return;
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ outcomeJson: schema.cloudAgentRuns.outcomeJson })
      .from(schema.cloudAgentRuns)
      .where(eq(schema.cloudAgentRuns.id, page.run.id))
      .for("update")
      .limit(1);
    if (!row) return;
    const previous = (row.outcomeJson ?? null) as Partial<CloudRunOutcome> | null;
    let next: CloudRunOutcome = {
      rubric: previous?.rubric ?? "",
      maxIterations: previous?.maxIterations ?? 0,
      iterations: previous?.iterations ?? 0,
      lastResult: previous?.lastResult ?? null,
      feedback: previous?.feedback ?? null,
    };
    for (const event of evaluations) {
      if (event.kind !== "outcome") continue;
      next = {
        ...next,
        // `iteration` is 0-indexed; a replayed page never lowers the count.
        iterations: Math.max(next.iterations, Math.max(0, Math.floor(event.iteration)) + 1),
        lastResult: event.result,
        feedback: event.feedback ? event.feedback.slice(0, FEEDBACK_MAX) : null,
      };
    }
    await tx
      .update(schema.cloudAgentRuns)
      .set({ outcomeJson: next as unknown as JsonRecord, updatedAt: page.deps.now() })
      .where(eq(schema.cloudAgentRuns.id, page.run.id));
  });
}
