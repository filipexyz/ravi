// `ravi.cloud_agents.questions.answer` (F1): the run's person answers an
// `ask_human` question of their run, as themselves, through the cloud agents
// service (`cloud-agents/questions.ts`). Never project-bound: a cloud run
// token never answers its own questions. Only the person the run acts for
// answers here, owners and admins included (they answer in the Console UI).

import { z } from "zod";

import { ConsoleApiError } from "@/server/console/api-error";
import type { CloudContext, CloudDeps } from "@/server/console/cloud-agents/access";
import { isCloudAgentsError } from "@/server/console/cloud-agents/errors";
import type { CloudRun } from "@/server/console/cloud-agents/types";

import { keepInBoundProject, operationForbidden, previewText } from "./context";
import type { OperationActor, OperationChangeLine, OperationHandler } from "./types";

export const CLOUD_QUESTIONS_ANSWER_OPERATION_ID = "ravi.cloud_agents.questions.answer";

const ID_MAX = 100;
const ANSWER_MAX_CHARS = 4_000;

export const cloudQuestionsAnswerInputSchema = z
  .object({
    runId: z.string().trim().min(1).max(ID_MAX),
    questionId: z.string().trim().min(1).max(ID_MAX),
    answer: z.string().trim().min(1).max(ANSWER_MAX_CHARS),
  })
  .strict();

export type CloudQuestionsOperationDeps = {
  cloudDeps?: CloudDeps;
  loadRun?: (ctx: CloudContext, runId: string, action: "read" | "write") => Promise<{ run: { projectId: string; actorUserId: string } }>;
  answerQuestion?: (ctx: CloudContext, runId: string, questionId: string, body: unknown) => Promise<{ run: CloudRun }>;
};

export function cloudQuestionsOperations(deps: CloudQuestionsOperationDeps = {}): OperationHandler[] {
  const answer: OperationHandler = {
    definition: {
      id: CLOUD_QUESTIONS_ANSWER_OPERATION_ID,
      title: "Answer a cloud run's question",
      description:
        "Answer a question a cloud agent run asked you (ask_human), as this person: the answer goes to the agent and the run continues. Only the person the run acts for may. Takes the run id and the open question's id from ravi.cloud_agents.runs.get.",
      class: "write",
      needsConfirmation: true,
      surfaces: ["mcp"],
      guests: false,
      inputSchema: () => ({
        type: "object",
        additionalProperties: false,
        properties: {
          runId: { type: "string", minLength: 1, maxLength: ID_MAX, description: "The cloud run id, from ravi.cloud_agents.runs.list." },
          questionId: { type: "string", minLength: 1, maxLength: ID_MAX, description: "The open question's id, from the run's questions." },
          answer: { type: "string", minLength: 1, maxLength: ANSWER_MAX_CHARS, description: "The answer for the agent." },
        },
        required: ["runId", "questionId", "answer"],
      }),
      validateInput: (input) => {
        cloudQuestionsAnswerInputSchema.parse(input);
      },
    },
    projectBound: false,
    run: async ({ actor, input }) => {
      const parsed = cloudQuestionsAnswerInputSchema.parse(input);
      const ctx = cloudContext(actor, deps);
      try {
        const loadRun = deps.loadRun ?? (await import("@/server/console/cloud-agents/lifecycle")).loadRunForCaller;
        const { run } = await loadRun(ctx, parsed.runId, "read");
        keepInBoundProject(actor, run.projectId);
        if (run.actorUserId !== actor.userId) throw operationForbidden("Only the person this run acts for answers its questions.");
        const answerQuestion = deps.answerQuestion ?? (await import("@/server/console/cloud-agents/questions")).answerCloudQuestion;
        const result = await answerQuestion(ctx, parsed.runId, parsed.questionId, { answer: parsed.answer });
        const question = result.run.questions.find((entry) => entry.id === parsed.questionId);
        return {
          run: { id: result.run.id, status: result.run.status, agentName: result.run.agentName },
          question: { id: parsed.questionId, status: question?.status ?? "answered", answeredAt: question?.answeredAt ?? null },
        };
      } catch (error) {
        if (isCloudAgentsError(error)) throw new ConsoleApiError(error.status, { error: error.code, reason: error.message });
        throw error;
      }
    },
    describeChange: (input) => {
      const lines: OperationChangeLine[] = [{ label: "ação", value: "responder a pergunta da execução do agente na nuvem" }];
      if (typeof input.runId === "string") lines.push({ label: "execução", value: input.runId });
      if (typeof input.questionId === "string") lines.push({ label: "pergunta", value: input.questionId });
      if (typeof input.answer === "string") lines.push({ label: "resposta", value: previewText(input.answer) });
      return lines;
    },
  };
  return [answer];
}

export const CLOUD_QUESTIONS_OPERATIONS: readonly OperationHandler[] = cloudQuestionsOperations();

/** The service's caller: an org member with a Console role, on the operation surface (no admin override). */
function cloudContext(actor: OperationActor, deps: CloudQuestionsOperationDeps): CloudContext {
  const role = actor.kind === "member" ? actor.orgRole : null;
  if (!role || !role?.actions.size) throw operationForbidden();
  return {
    workspace: { user: { id: actor.userId }, organization: { id: actor.organizationId }, membership: { role } },
    requestId: actor.requestId,
    surface: "operation",
    deps: deps.cloudDeps,
  };
}
