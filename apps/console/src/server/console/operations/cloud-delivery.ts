// `ravi.channels.deliver`: the one product operation that needs a cloud run. A cloud run posts text into the chat session it
// was started from (its delivery installation), as the person; the operation reads `cloud_agent_runs` and
// `cloud_agent_approvals`, so it belongs to the cloud-agents module. The other product operations (`agent-product.ts`) work
// in any distribution. Project-bound; it asks (MCP confirmation, or a cloud run's approval). See
// `.ravi/specs/console/operations/SPEC.md`.

import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { AGENT_INBOX_TARGET_LOCAL_INSTALLATION, recordAgentInboxItem } from "@/server/console/agent-inbox";
import { CLOUD_ACTIVE_RUN_STATUSES, type CloudDelivery } from "@/server/console/cloud-agents/types";
import { currentCloudRunScope } from "@/server/console/run-scope";
import { db, schema } from "@/server/db";
import type { JsonRecord } from "@/server/db/schema";

import { type AgentProductOperationDeps, guarded, objectSchema, writeDefinition } from "./agent-product";
import { operationForbidden, operationIdempotencyKey, previewText } from "./context";
import type { OperationActor, OperationChangeLine, OperationHandler } from "./types";

export const CHANNELS_DELIVER_OPERATION_ID = "ravi.channels.deliver";

/** The inbox item `ravi.channels.deliver` records for the run's delivery installation. */
export const CLOUD_DELIVERY_MESSAGE_EVENT = "cloud_agents.delivery.message";

const DELIVER_TEXT_MAX = 4_000;

export const channelsDeliverInputSchema = z
  .object({ text: z.string().trim().min(1).max(DELIVER_TEXT_MAX), to: z.literal("origin").optional() })
  .strict();

export type CloudDeliveryOperationDeps = Pick<AgentProductOperationDeps, "now">;

export function cloudDeliveryOperations(deps: CloudDeliveryOperationDeps = {}): OperationHandler[] {
  const channelsDeliver: OperationHandler = {
    definition: writeDefinition({
      id: CHANNELS_DELIVER_OPERATION_ID,
      title: "Post into the run's conversation",
      description:
        'Post text into the chat this cloud run was started from (its delivery session), as this person; the local Ravi posts it there. Only a cloud run started from a chat session may; it never opens a new conversation. to is "origin" (the only target). Always asks the person first.',
      inputSchema: () =>
        objectSchema(
          {
            text: { type: "string", minLength: 1, maxLength: DELIVER_TEXT_MAX, description: "The message." },
            to: { type: "string", enum: ["origin"], description: "Where: the run's own conversation." },
          },
          ["text"],
        ),
      validateInput: (input) => {
        channelsDeliverInputSchema.parse(input);
      },
    }),
    projectBound: true,
    run: ({ actor, input, idempotencySeed }) =>
      guarded(async () => {
        const parsed = channelsDeliverInputSchema.parse(input);
        return deliverToOrigin(actor, parsed.text, idempotencySeed, input, deps);
      }),
    describeChange: (input) => {
      const lines: OperationChangeLine[] = [{ label: "ação", value: "enviar uma mensagem na conversa de onde a execução começou" }];
      if (typeof input.text === "string") lines.push({ label: "mensagem", value: previewText(input.text) });
      return lines;
    },
  };

  return [channelsDeliver];
}

export const CLOUD_DELIVERY_OPERATIONS: readonly OperationHandler[] = cloudDeliveryOperations();

/**
 * `ravi.channels.deliver`: only inside a cloud run's call (`run-scope.ts`), for
 * the run that acts for this person in its own project and was started from a
 * chat session. The approval the call consumed names the run when the token
 * did not.
 */
async function deliverToOrigin(actor: OperationActor, text: string, seed: string | undefined, input: Record<string, unknown>, deps: CloudDeliveryOperationDeps) {
  const scope = currentCloudRunScope();
  if (!actor.boundProjectId || !scope || scope.projectId !== actor.boundProjectId) {
    throw operationForbidden("Only a cloud run posts into its own conversation.");
  }
  let candidates = [...scope.runIds];
  const approvalId = seed?.startsWith("cloud:") ? seed.slice("cloud:".length) : null;
  if (approvalId && /^[0-9a-f-]{36}$/i.test(approvalId) && candidates.length > 1) {
    const [approval] = await db
      .select({ runId: schema.cloudAgentApprovals.runId })
      .from(schema.cloudAgentApprovals)
      .where(eq(schema.cloudAgentApprovals.id, approvalId.toLowerCase()))
      .limit(1);
    if (approval && candidates.includes(approval.runId)) candidates = [approval.runId];
  }
  if (!candidates.length) throw operationForbidden("Only a cloud run posts into its own conversation.");
  const runs = await db
    .select({ id: schema.cloudAgentRuns.id, deliveryJson: schema.cloudAgentRuns.deliveryJson, agentName: schema.cloudAgents.name })
    .from(schema.cloudAgentRuns)
    .innerJoin(schema.cloudAgents, eq(schema.cloudAgents.id, schema.cloudAgentRuns.agentId))
    .where(
      and(
        inArray(schema.cloudAgentRuns.id, candidates),
        eq(schema.cloudAgentRuns.organizationId, actor.organizationId),
        eq(schema.cloudAgentRuns.projectId, actor.boundProjectId),
        eq(schema.cloudAgentRuns.actorUserId, actor.userId),
        inArray(schema.cloudAgentRuns.status, [...CLOUD_ACTIVE_RUN_STATUSES]),
      ),
    );
  const deliverable = runs.filter((run) => {
    const delivery = run.deliveryJson as CloudDelivery | null;
    return delivery?.kind === "session" && typeof delivery.installationId === "string" && delivery.installationId.length > 0;
  });
  if (!deliverable.length) {
    throw operationForbidden("This run has no conversation to post into: it was not started from a chat session.");
  }
  if (deliverable.length > 1) throw operationForbidden("More than one active run could be posting; Ravi cannot tell which conversation is this run's.");
  const run = deliverable[0]!;
  const delivery = run.deliveryJson as CloudDelivery;
  const key = operationIdempotencyKey(actor, CHANNELS_DELIVER_OPERATION_ID, seed, input);
  const item = await recordAgentInboxItem({
    organizationId: actor.organizationId,
    projectId: actor.boundProjectId,
    sourceType: "cloud_agents",
    sourceId: run.id,
    eventType: CLOUD_DELIVERY_MESSAGE_EVENT,
    category: "cloud_agents",
    severity: "info",
    sensitivity: "customer_data",
    title: `Message from ${run.agentName}`.slice(0, 200),
    summary: text.slice(0, 240),
    actorType: "agent",
    actorId: run.id,
    targetType: AGENT_INBOX_TARGET_LOCAL_INSTALLATION,
    targetId: delivery.installationId!,
    dedupeKey: `cloud_agents:run:${run.id}:message:${key}`,
    payloadJson: { delivery: delivery as unknown as JsonRecord, runId: run.id, agentName: run.agentName, projectId: actor.boundProjectId, text, to: "origin" },
    linksJson: {},
    occurredAt: (deps.now ?? (() => new Date()))(),
  });
  return {
    delivered: { runId: run.id, installationId: delivery.installationId, sessionName: delivery.sessionName ?? null, itemId: item?.id ?? null },
  };
}
