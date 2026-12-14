import { getSession } from "../../router/sessions.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { getSlackThreadLifecycle, type SlackThreadLifecycleRecord } from "./thread-lifecycle-store.js";

export function threadInitialInstruction(record: SlackThreadLifecycleRecord) {
  return `[System] Execute: [from: ${record.parentSessionName}] ${record.initialPrompt}`;
}

/** A closed or replaced child must not be woken by the saved first instruction. */
export function threadBootstrapState(sessionKey: string, prompt: RuntimeLaunchPrompt) {
  const meta = prompt._slackThreadLifecycle;
  if (meta?.eventType !== "thread.created") return "unrelated";
  const record = getSlackThreadLifecycle(meta.requestId);
  if (
    !record ||
    record.source !== "action" ||
    record.parentSessionKey !== meta.parentSessionKey ||
    prompt._turnOrigin?.principal?.type !== "agent" ||
    prompt._turnOrigin.principal.id !==
      (getSession(record.initiatorSessionKey ?? record.parentSessionKey)?.agentId ?? prompt.source?.actorAgentId) ||
    prompt.prompt !== threadInitialInstruction(record) ||
    meta.childSessionKey !== sessionKey ||
    record.initiatorContextId !== prompt._turnOrigin?.callerContextId ||
    record.providerThreadId !== meta.providerThreadId ||
    !prompt.source?.actorAgentId ||
    getSession(sessionKey)?.agentId !== prompt.source.actorAgentId
  )
    return "retired";
  if (record.closeSequence !== 0) return record.status === "open" ? "retired" : "cancelled";
  if (record.status === "starting" || record.status === "root_delivered") return "waiting";
  return record.status === "open" && record.childSessionKey === sessionKey ? "active" : "cancelled";
}
