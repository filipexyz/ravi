import { publishSessionPrompt } from "../omni/session-stream.js";

type TaskSessionPromptPublisher = (
  sessionName: string,
  payload: Record<string, unknown>,
  options?: { beforePublish?: () => void },
) => Promise<void>;

let taskSessionPromptPublisher: TaskSessionPromptPublisher = publishSessionPrompt;

export async function publishTaskSessionPrompt(
  sessionName: string,
  payload: Record<string, unknown>,
  beforePublish?: () => void,
): Promise<void> {
  if (beforePublish) await taskSessionPromptPublisher(sessionName, payload, { beforePublish });
  else await taskSessionPromptPublisher(sessionName, payload);
}

export function setTaskSessionPromptPublisherForTests(publisher?: TaskSessionPromptPublisher): void {
  taskSessionPromptPublisher = publisher ?? publishSessionPrompt;
}
